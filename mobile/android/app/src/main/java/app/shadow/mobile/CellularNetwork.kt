package app.shadow.mobile

import android.app.ActivityManager
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Process
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

private fun NetworkCapabilities.facts() = LinkFacts(
    wifi = hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
    cellular = hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
    nonVpn = hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
        !hasTransport(NetworkCapabilities.TRANSPORT_VPN),
    suspended = Build.VERSION.SDK_INT >= 28 && !hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED),
    internet = hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
    validated = hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
)

/** Single-use process lease. onLost must enqueue teardown, not wait for it.
 * Keep the binding until the owner has stopped the tunnel and calls close(). */
internal class CellularNetwork(context: Context, private val onLost: () -> Unit) {
    companion object {
        private val lock = Any()
        private var owner: CellularNetwork? = null

        private fun ConnectivityManager.allowedDefault(): Network? {
            val network = activeNetwork ?: return null
            val link = getNetworkCapabilities(network)?.facts() ?: return null
            return network.takeIf { link.defaultAllowed(restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED) }
        }

        fun eligible(context: Context): Boolean = runCatching {
            context.getSystemService(ConnectivityManager::class.java)?.allowedDefault() != null
        }.getOrDefault(false)
    }

    private val app = context.applicationContext
    private val cm = checkNotNull(app.getSystemService(ConnectivityManager::class.java))
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val callbacks = mutableListOf<ConnectivityManager.NetworkCallback>()
    private lateinit var policy: CellularPolicy<Network>
    private var watchingRestrictions = false
    private var closed = false
    private var binding: Network? = null

    private fun checkProcess() {
        val name = if (Build.VERSION.SDK_INT >= 28) Application.getProcessName() else {
            app.getSystemService(ActivityManager::class.java)?.runningAppProcesses
                ?.firstOrNull { it.pid == Process.myPid() }?.processName
        }
        check(name == "${app.packageName}:cellular" && name != app.applicationInfo.processName)
    }

    private fun update(change: CellularPolicy<Network>.() -> Unit) = synchronized(lock) {
        if (owner !== this || closed || policy.lost) return@synchronized
        policy.change()
        wake.trySend(Unit)
        if (policy.lost && binding != null) onLost()
    }

    private fun watch(default: Boolean) = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = update { available(default, network) }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) =
            update { changed(default, network, caps.facts()) }
        override fun onBlockedStatusChanged(network: Network, blocked: Boolean) =
            update { this.blocked(default, network, blocked) }
        override fun onLost(network: Network) = update { invalidate() }
        override fun onUnavailable() = update { invalidate() }
    }

    private val vpn = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = update { invalidate() }
    }
    private val restrictions = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = update { invalidate() }
    }

    private fun register() {
        ContextCompat.registerReceiver(app, restrictions,
            IntentFilter(ConnectivityManager.ACTION_RESTRICT_BACKGROUND_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
        watchingRestrictions = true
        val wifi = watch(true)
        cm.registerDefaultNetworkCallback(wifi)
        callbacks.add(wifi)
        cm.registerNetworkCallback(NetworkRequest.Builder().clearCapabilities()
            .addTransportType(NetworkCapabilities.TRANSPORT_VPN).build(), vpn)
        callbacks.add(vpn)
        val cell = watch(false)
        cm.requestNetwork(NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(), cell)
        callbacks.add(cell)
    }

    // Confirm snapshots outside Android callback delivery (including API 24–25,
    // where onAvailable need not be followed by initial capability callbacks).
    @Suppress("DEPRECATION")
    private fun tryBind(wifi: Network): Boolean = synchronized(lock) {
        check(!closed && !policy.lost && owner === this)
        val cell = policy.candidate() ?: return false
        if (cm.getNetworkCapabilities(cell)?.facts()?.ready() != true) return false
        check(cm.allNetworks.none { cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true })
        check(cm.allowedDefault() == wifi && cm.boundNetworkForProcess == null)
        binding = cell
        check(cm.bindProcessToNetwork(cell) && cm.boundNetworkForProcess == cell)
        check(cm.allowedDefault() == wifi && cm.getNetworkCapabilities(cell)?.facts()?.ready() == true)
        policy.markBound()
        true
    }

    suspend fun acquire() {
        synchronized(lock) {
            check(!closed && owner == null)
            owner = this
        }
        var acquired = false
        try {
            val ok = withTimeoutOrNull(6_000L) {
                withContext(Dispatchers.IO) {
                    checkProcess()
                    val wifi = synchronized(lock) {
                        check(!closed && cm.boundNetworkForProcess == null)
                        val initial = checkNotNull(cm.allowedDefault())
                        policy = CellularPolicy(initial, Build.VERSION.SDK_INT >= 29)
                        register()
                        initial
                    }
                    do {
                        wake.receive()
                        currentCoroutineContext().ensureActive()
                    } while (!tryBind(wifi))
                    true
                }
            }
            check(ok == true) { "Cellular request timed out" }
            currentCoroutineContext().ensureActive()
            synchronized(lock) {
                check(!closed && !policy.lost)
                acquired = true
            }
        } finally {
            if (!acquired) close()
        }
    }

    fun close() = synchronized(lock) {
        if (closed) return@synchronized
        closed = true
        wake.close()
        if (owner !== this) return@synchronized
        try {
            callbacks.forEach { runCatching { cm.unregisterNetworkCallback(it) } }
            callbacks.clear()
            if (watchingRestrictions) runCatching { app.unregisterReceiver(restrictions) }
            if (binding != null && cm.boundNetworkForProcess == binding) {
                check(cm.bindProcessToNetwork(null))
            }
        } finally {
            owner = null
        }
    }
}
