package app.shadow.mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.channels.Channel
import computer.iroh.*
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

private val phoneAlpn = "shadow/phone/1".toByteArray()
private const val CHUNK = 32 * 1024

internal class IrohTunnel private constructor(
    private var endpoint: Endpoint,
    private val network: ConnectivityManager,
    @Volatile private var target: IrohTarget,
    private val cellular: Boolean
) {
    val mainId get() = target.id
    val relay get() = target.relay
    val peerId = endpoint.id().use { it.toBytes().toHexString() }
    private val listener = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    val origin = "http://127.0.0.1:${listener.localPort}"
    private val job = SupervisorJob()
    private val scope = CoroutineScope(job + Dispatchers.IO)
    private val sockets = ConcurrentHashMap.newKeySet<Socket>()
    private val dial = Mutex()
    private val relayLock = Mutex()
    private var installedRelay = target.relay
    @Volatile private var connection: Connection? = null
    private var watcher: WatchHandle? = null
    private var lastDiscovery = -2_000L
    private val recovery = IrohRecovery()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val inspect = Channel<Unit>(Channel.CONFLATED)
    @Volatile var health = RelayHealth.NONE
        private set
    @Volatile var rebuilds = 0
        private set
    private val changes = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = recheck()
        override fun onLost(network: Network) = recheck()
    }

    fun recheck() { wake.trySend(Unit) }

    companion object {
        private suspend fun bind(relay: String?, key: () -> ByteArray): Endpoint = EndpointBuilder().use { builder ->
            builder.applyMinimal()
            builder.alpns(emptyList())
            builder.minRelayProtocolVersion(RelayProtocolVersion.V3)
            RelayMap.empty().use { map ->
                relay?.let { map.insert(RelayConfig(it, 7842u)) }
                RelayMode.custom(map).use { builder.relayMode(it) }
            }
            val seed = key()
            try { builder.secretKey(seed) } finally { seed.fill(0) }
            builder.bind()
        }

        suspend fun start(context: Context, target: IrohTarget, create: Boolean, cellular: Boolean = false): IrohTunnel {
            require(!cellular || (!create && target.relay != null && target.addresses.isEmpty()))
            IrohAndroid.installAndroidContext(context)
            // Parse the pinned key before creating a persistent identity.
            EndpointId.fromString(target.id).close()
            val endpoint = bind(target.relay) { IrohIdentity.load(context, create) }
            val tunnel = try {
                IrohTunnel(endpoint, checkNotNull(context.getSystemService(ConnectivityManager::class.java)), target, cellular)
            } catch (e: Throwable) {
                endpoint.close()
                throw e
            }
            try {
                tunnel.network.registerDefaultNetworkCallback(tunnel.changes)
                tunnel.scope.launch { tunnel.accept() }
                tunnel.scope.launch { tunnel.forwardChanges() }
                tunnel.scope.launch { tunnel.monitor() }
                return tunnel
            } catch (e: Throwable) {
                tunnel.stop()
                throw e
            }
        }
    }

    suspend fun update(next: IrohTarget) = relayLock.withLock {
        val old = target
        require(old.id == next.id)
        require(!cellular || (next.addresses.isEmpty() && next.relay != null))
        installRelay(next.relay)
        target = next
        if (old.relay != next.relay) connection?.let { active ->
            runCatching { enforcePath(active, active.paths()) }
        }
        Unit
    }

    // Called under relayLock. Track removal separately so a failed insert can be retried.
    private suspend fun installRelay(url: String?, reset: Boolean = false) {
        if (!reset && url == installedRelay) return
        installedRelay?.let { endpoint.removeRelay(it) }
        installedRelay = null
        url?.let { endpoint.insertRelay(RelayConfig(it, 7842u)) }
        installedRelay = url
    }

    private fun home(): RelayHealth {
        val relay = target.relay ?: return RelayHealth.NONE
        if (installedRelay != relay) return RelayHealth.MISSING
        val status = endpoint.homeRelayStatus().firstOrNull { it.url == relay } ?: return RelayHealth.STARTING
        return relayHealth(status.isConnected, status.authDeniedReason != null, status.isProtocolIncompatible, status.lastError)
    }

    private fun traffic(): Pair<Long, Long>? = connection?.takeIf { it.closeReason() == null }?.stats()?.let {
        it.udpTxDatagrams to it.udpRxDatagrams
    }

    // Do not queue networkChange behind an in-flight 15-second connection attempt.
    private suspend fun forwardChanges() {
        for (event in wake) {
            recovery.linkChanged()
            try {
                relayLock.withLock { withTimeoutOrNull(3_000) { endpoint.networkChange() } }
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                Log.w("ShadowIroh", "network change failed")
            }
            inspect.trySend(Unit)
        }
    }

    private suspend fun monitor() {
        while (scope.isActive) {
            val changed = withTimeoutOrNull(5_000) { inspect.receive() } != null
            try {
                dial.withLock {
                    relayLock.withLock {
                        if (changed) lastDiscovery = -2_000L
                        val state = home()
                        if (health != state) {
                            health = state
                            Log.i("ShadowIroh", "home=$state")
                        }
                        val before = traffic()
                        when (recovery.check(SystemClock.elapsedRealtime(), state, network.activeNetwork != null, before)) {
                            Repair.WAIT -> Unit
                            Repair.REINSTALL -> installRelay(target.relay, reset = true)
                            Repair.REBIND -> rebuild(before?.second)
                        }
                    }
                }
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                Log.w("ShadowIroh", "transport check failed")
            }
        }
    }

    // Both locks held, in dial -> relay order. Keep the loopback server, WebView
    // origin and durable identity. Bind without a relay so two live endpoints
    // never compete for the same registration. Never replay an existing stream.
    private suspend fun rebuild(previousRx: Long?) {
        val old = endpoint
        val next = bind(null) { old.secretKey().use { it.toBytes() } }
        try {
            currentCoroutineContext().ensureActive()
            check(next.id().use { it.toBytes().toHexString() } == peerId)
            if (traffic()?.second?.let { it != previousRx } == true) return
            watcher?.close()
            watcher = null
            connection?.use { runCatching { it.close(0, byteArrayOf()) } }
            connection = null
            endpoint = next
            installedRelay = null
            lastDiscovery = -2_000L
            rebuilds++
            shutdown(old)
            currentCoroutineContext().ensureActive()
            installRelay(target.relay)
            Log.i("ShadowIroh", "transport rebuilt")
        } finally {
            if (endpoint !== next) shutdown(next)
        }
    }

    private suspend fun shutdown(ep: Endpoint) = withContext(NonCancellable) {
        ep.use { runCatching { withTimeout(3_000) { it.shutdown() } } }
        Unit
    }

    // Without a relay, enforce private IPv4 even on migration. With a private
    // relay, allow authenticated NAT traversal: isIp may become a public socket.
    // The custom relay map and dial hint set the sole allowed relay, not the
    // presentation format of a PathSnapshot's remoteAddr.
    private fun enforcePath(active: Connection, paths: List<PathSnapshot>): String {
        val path = paths.firstOrNull { it.isSelected } ?: return "connecting"
        val selected = target.selectedPath(path.isIp, path.isRelay, path.remoteAddr)
        if (selected == "offline") active.close(1, byteArrayOf())
        return selected
    }

    fun path(): String {
        val active = connection ?: return if (dial.isLocked) "connecting" else "offline"
        return runCatching {
            if (active.closeReason() != null) "offline" else enforcePath(active, active.paths())
        }.getOrDefault("offline")
    }

    private suspend fun stream(): BiStream {
        val active = dial.withLock {
            connection?.takeIf { it.closeReason() == null } ?: run {
                watcher?.close()
                watcher = null
                connection?.close()
                connection = null
                val hint = target
                val now = android.os.SystemClock.elapsedRealtime()
                val found = if (!cellular && now - lastDiscovery >= 2_000) {
                    lastDiscovery = now
                    runCatching { IrohDiscovery.lookup(network, hint.id) }.getOrNull()
                } else null
                currentCoroutineContext().ensureActive()
                val routes = (listOfNotNull(found) + hint.addresses).distinct()
                val connected = try {
                    EndpointId.fromString(hint.id).use { id ->
                        EndpointAddr(id, hint.relay, routes).use { addr ->
                            endpoint.connect(addr, phoneAlpn)
                        }
                    }
                } catch (e: Exception) {
                    // Include the 15s stream deadline, not requests merely queued
                    // behind this dial. No payload has been forwarded yet.
                    if (scope.isActive) recovery.dialFailed(SystemClock.elapsedRealtime())
                    throw e
                }
                if (!connected.remoteId().use { it.toBytes().toHexString() == hint.id } ||
                    !connected.alpn().contentEquals(phoneAlpn)) {
                    connected.close(1, byteArrayOf())
                    connected.close()
                    error("Unexpected peer")
                }
                watcher = connected.watchPaths(object : PathChangeCallback {
                    override suspend fun onChange(paths: List<PathSnapshot>) {
                        runCatching { enforcePath(connected, paths) }
                    }
                })
                connection = connected
                val stats = connected.stats()
                recovery.connected(stats.udpTxDatagrams, stats.udpRxDatagrams)
                connected
            }
        }
        try {
            while (active.closeReason() == null) {
                when (enforcePath(active, active.paths())) {
                    "connecting" -> delay(25)
                    "offline" -> break
                    else -> return active.openBi()
                }
            }
            error("No permitted path")
        } catch (e: Exception) {
            // A stuck path or openBi can time out without emitting datagrams.
            if (scope.isActive && connection === active) recovery.dialFailed(SystemClock.elapsedRealtime())
            throw e
        }
    }

    private suspend fun accept() {
        while (scope.isActive) {
            val socket = try { listener.accept() } catch (_: Exception) {
                if (listener.isClosed) return
                delay(250)
                continue
            }
            if (sockets.size >= 16) {
                runCatching { socket.close() }
                continue
            }
            sockets.add(socket)
            scope.launch {
                try { serve(socket) } catch (_: Exception) {
                    // Invalid request, disconnect or dial failure: never log request bytes or tickets.
                }
            }.invokeOnCompletion {
                runCatching { socket.close() }
                sockets.remove(socket)
            }
        }
    }

    private suspend fun serve(socket: Socket) {
        socket.tcpNoDelay = true
        socket.soTimeout = 5000
        val input = socket.getInputStream().buffered(CHUNK)
        val header = firstRequest(input)
        socket.soTimeout = 0
        // Only retry before any request bytes have been forwarded.
        val bi = withTimeout(15_000) {
            try { stream() } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                if (connection?.closeReason() == null && connection != null) throw e
                delay(200)
                stream()
            }
        }
        bi.use {
            bi.send().use { tx ->
                bi.recv().use { rx ->
                    tx.writeAll(header)
                    bridge(socket, input, tx, rx)
                }
            }
        }
    }

    private fun firstRequest(input: InputStream): ByteArray {
        val bytes = ByteArray(CHUNK)
        var tail = 0
        for (i in bytes.indices) {
            val b = input.read()
            require(b >= 0)
            bytes[i] = b.toByte()
            tail = (tail shl 8) or b
            if (tail == 0x0d0a0d0a) {
                checkLoopbackHeader(String(bytes, 0, i + 1, Charsets.ISO_8859_1), listener.localPort)
                return bytes.copyOf(i + 1)
            }
        }
        error("Header too large")
    }

    private suspend fun bridge(socket: Socket, input: InputStream, tx: SendStream, rx: RecvStream) = coroutineScope {
        val upload = launch {
            val buffer = ByteArray(CHUNK)
            while (isActive) {
                val count = input.read(buffer)
                if (count < 0) {
                    tx.finish()
                    return@launch
                }
                tx.writeAll(if (count == buffer.size) buffer else buffer.copyOf(count))
            }
        }
        try {
            val output = socket.getOutputStream()
            while (isActive) {
                val bytes = rx.read(CHUNK.toUInt())
                if (bytes.isEmpty()) break
                output.write(bytes)
            }
        } finally {
            // Wake a blocking TCP read even if QUIC ended first.
            upload.cancel()
            socket.close()
        }
    }

    suspend fun stop() {
        runCatching { network.unregisterNetworkCallback(changes) }
        job.cancel()
        runCatching { listener.close() }
        sockets.forEach { runCatching { it.close() } }
        job.join()
        watcher?.close()
        connection?.use { runCatching { it.close(0, byteArrayOf()) } }
        shutdown(endpoint)
    }
}
