package app.shadow.mobile

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

private const val OPEN = 1
private const val STATUS = 2
private const val UPDATE = 3
private const val CLOSE = 4
private const val LOST = 5

// Iroh owns its UDP, relay and DNS sockets. The Kotlin binding cannot bind
// those individually to an Android Network. Isolate ONLY the fallback endpoint
// in this bound service so WebView, downloads outside the tunnel, and the rest
// of the app retain the system default. No pairing codes or grants cross IPC.
class CellularTunnelService : Service() {
    private companion object {
        // An old Service may still be releasing its process binding on rebind.
        val routing = Mutex()
    }
    private val worker = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var lease: CellularNetwork? = null
    private var tunnel: IrohTunnel? = null
    private var owner: Messenger? = null
    @Volatile private var destroyed = false

    private suspend fun release() {
        val old = tunnel
        tunnel = null
        owner = null
        try { old?.stop() } finally {
            lease?.close()
            lease = null
        }
    }

    private suspend fun open(client: Messenger, target: IrohTarget) {
        check(owner == null && target.relay != null && target.addresses.isEmpty())
        owner = client
        val cellular = CellularNetwork(applicationContext) {
            worker.launch {
                routing.withLock {
                    if (owner === client) {
                        try { release() } finally { runCatching { client.send(Message.obtain(null, LOST)) } }
                    }
                }
            }
        }
        lease = cellular
        cellular.acquire()
        check(!destroyed)
        tunnel = IrohTunnel.start(applicationContext, target, create = false, cellular = true)
    }

    private val incoming = Messenger(Handler(Looper.getMainLooper()) { message ->
        if (message.sendingUid != applicationInfo.uid) return@Handler true
        val client = message.replyTo ?: return@Handler true
        val command = message.what
        val serial = message.arg1
        val targetText = message.data.getString("target")
        worker.launch(start = CoroutineStart.UNDISPATCHED) {
            routing.withLock {
                withContext(Dispatchers.IO) {
                    val reply = Message.obtain(null, command, serial, 0)
                    try {
                        check(!destroyed)
                        if (command == OPEN) open(client, IrohTarget.parse(JSONObject(checkNotNull(targetText))))
                        check(owner?.binder == client.binder)
                        val active = checkNotNull(tunnel)
                        when (command) {
                            OPEN -> {
                                reply.data.putString("origin", active.origin)
                                reply.data.putString("peerId", active.peerId)
                            }
                            STATUS -> {
                                reply.data.putString("path", active.path())
                                reply.data.putString("relayHealth", active.health.name)
                                reply.data.putInt("transportRebuilds", active.rebuilds)
                            }
                            UPDATE -> active.update(IrohTarget.parse(JSONObject(checkNotNull(targetText))))
                            CLOSE -> release()
                            else -> error("Unknown tunnel operation")
                        }
                        reply.arg2 = 1
                    } catch (_: Exception) {
                        if (owner?.binder == client.binder) release()
                    } catch (_: LinkageError) {
                        if (owner?.binder == client.binder) release()
                    }
                    try { client.send(reply) } catch (_: RemoteException) {
                        if (owner?.binder == client.binder) release()
                    }
                }
            }
        }
        true
    })

    override fun onBind(intent: Intent): IBinder = incoming.binder
    override fun onDestroy() {
        destroyed = true
        worker.launch(start = CoroutineStart.UNDISPATCHED) {
            try { routing.withLock { withContext(Dispatchers.IO) { release() } } }
            finally { worker.cancel() }
        }
        super.onDestroy()
    }
}

// Calls are serialized by ShadowIrohPlugin. A dedicated reply binder per lease
// prevents late messages or a previous owner's close from affecting a successor.
internal class CellularTunnel(private val context: Context, private val lost: () -> Unit) : ServiceConnection {
    private val ready = CompletableDeferred<Messenger>()
    @Volatile private var bound = false
    @Volatile private var dead = false
    @Volatile private var awaiting: CompletableDeferred<Bundle>? = null
    @Volatile private var serial = 0
    private val reply = Messenger(Handler(Looper.getMainLooper()) { message ->
        if (message.what == LOST) disconnected()
        else if (message.arg1 == serial) {
            if (message.arg2 == 1) awaiting?.complete(message.data)
            else awaiting?.completeExceptionally(IllegalStateException())
        }
        true
    })
    private fun disconnected() {
        if (dead) return
        dead = true
        ready.completeExceptionally(IllegalStateException())
        awaiting?.completeExceptionally(IllegalStateException())
        if (bound) lost()
    }
    override fun onServiceConnected(name: ComponentName, service: IBinder) { ready.complete(Messenger(service)) }
    override fun onServiceDisconnected(name: ComponentName) = disconnected()
    override fun onBindingDied(name: ComponentName) = disconnected()
    override fun onNullBinding(name: ComponentName) = disconnected()

    private suspend fun request(command: Int, target: IrohTarget? = null): Bundle = withTimeout(if (command == OPEN) 10_000L else 4_000L) {
        val service = ready.await()
        val result = CompletableDeferred<Bundle>()
        val message = Message.obtain(null, command, ++serial, 0)
        message.replyTo = reply
        if (target != null) {
            val remote = JSONObject().put("kind", "iroh").put("endpointId", target.id)
                .put("addresses", org.json.JSONArray()).put("relayUrl", checkNotNull(target.relay))
            message.data.putString("target", remote.toString())
        }
        awaiting = result
        try {
            check(!dead && bound)
            service.send(message)
            result.await()
        } finally { awaiting = null }
    }
    suspend fun open(target: IrohTarget): Bundle {
        bound = context.bindService(Intent(context, CellularTunnelService::class.java), this, Context.BIND_AUTO_CREATE)
        check(bound)
        return request(OPEN, target)
    }
    private suspend fun activeCall(command: Int, target: IrohTarget? = null): Bundle = try {
        request(command, target)
    } catch (e: Exception) {
        // A failed update/status (including an IPC timeout) is terminal for
        // this lease. Let the host unbind and reverify on the default route.
        disconnected()
        throw e
    }
    suspend fun status() = activeCall(STATUS)
    suspend fun update(target: IrohTarget) { activeCall(UPDATE, target) }
    suspend fun stop() {
        if (!bound) return
        try {
            if (!dead && ready.isCompleted) runCatching { request(CLOSE) }
        } finally {
            bound = false
            dead = true
            context.unbindService(this)
        }
    }
}
