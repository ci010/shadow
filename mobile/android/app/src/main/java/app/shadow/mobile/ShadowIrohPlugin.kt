package app.shadow.mobile

import android.Manifest
import android.net.ConnectivityManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.getcapacitor.PermissionState
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray

@CapacitorPlugin(name = "ShadowIroh", permissions = [
    Permission(alias = "notice", strings = [Manifest.permission.POST_NOTIFICATIONS])
])
class ShadowIrohPlugin : Plugin() {
    private val worker = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lock = Mutex()
    @Volatile private var tunnel: IrohTunnel? = null
    @Volatile private var destroyed = false

    // Enqueue in bridge invocation order, but never execute native calls on the bridge thread.
    private fun submit(call: PluginCall, action: suspend () -> JSObject?) {
        worker.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                lock.withLock {
                    withContext(Dispatchers.IO) {
                        check(!destroyed)
                        action()?.let { call.resolve(it) } ?: call.resolve()
                    }
                }
            } catch (_: Exception) {
                call.reject("Iroh operation failed.", "IROH_FAILED")
            } catch (_: LinkageError) {
                call.reject("Iroh unavailable on this device.", "IROH_UNAVAILABLE")
            }
        }
    }

    @PluginMethod
    fun discover(call: PluginCall) = submit(call) {
        require(call.data.length() == 1)
        val input = call.data.getJSONArray("endpointIds")
        val ids = IrohDiscovery.endpointIds(input.length()) { input.get(it) }
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val found = if (manager == null) emptyList() else IrohDiscovery.discover(manager, ids)
        JSObject().apply { put("endpointIds", JSONArray(found)) }
    }

    @PluginMethod
    fun open(call: PluginCall) = submit(call) {
        val target = IrohTarget.parse(call.data.getJSONObject("target"))
        val create = call.data.get("create") as Boolean
        val active = tunnel?.also { it.update(target) }
            ?: IrohTunnel.start(context.applicationContext, target, create).also { tunnel = it }
        JSObject().apply {
            put("origin", active.origin)
            put("peerId", active.peerId)
        }
    }

    @PluginMethod
    fun update(call: PluginCall) = submit(call) {
        checkNotNull(tunnel).update(IrohTarget.parse(call.data.getJSONObject("target")))
        null
    }

    @PluginMethod
    fun status(call: PluginCall) = submit(call) {
        JSObject().apply {
            put("path", tunnel?.path() ?: "offline")
            tunnel?.let {
                put("peerId", it.peerId)
                put("relayHealth", it.health.name)
                put("transportRebuilds", it.rebuilds)
            }
        }
    }

    @PluginMethod
    fun close(call: PluginCall) = submit(call) {
        withContext(Dispatchers.Main) { cancelService() }
        stop()
        null
    }

    private suspend fun stop() {
        val current = tunnel
        tunnel = null
        current?.stop()
    }

    // Only the Android main thread changes the lease, including permission
    // results, notification actions and lifecycle callbacks. Never persist it.
    private val main = Handler(Looper.getMainLooper())
    private var resumed = false
    private var pending: PluginCall? = null
    private var granted = false
    private var monitor: Job? = null
    internal var limit: ChatLimit? = null
        private set
    private val startTimeout = Runnable { cancelService() }
    private fun state() = JSObject().apply { put("active", IrohChatService.running(this@ShadowIrohPlugin)) }
    private fun duration(call: PluginCall) = ChatLimit(checkNotNull((call.data.opt("ms") as? Number)?.toString()?.toLongOrNull()))
    internal fun canStart() = !destroyed && resumed && !activity.isFinishing && tunnel != null && pending != null && granted

    @PluginMethod
    fun residency(call: PluginCall) {
        main.post { call.resolve(state()) }
    }

    @PluginMethod
    fun startResidency(call: PluginCall) {
        main.post {
            if (pending != null || limit != null || destroyed || !resumed || tunnel == null) {
                call.reject("Chat service unavailable.")
                return@post
            }
            pending = call
            try {
                limit = duration(call)
                if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notice") != PermissionState.GRANTED) {
                    requestPermissionForAlias("notice", call, "noticeResult")
                } else startGranted()
            } catch (_: Exception) { cancelService() }
        }
    }

    @PermissionCallback
    private fun noticeResult(call: PluginCall?) {
        if (call == null || call !== pending) return
        try {
            if (getPermissionState("notice") != PermissionState.GRANTED) cancelService()
            else if (resumed) startGranted() else granted = true // Result can precede onResume.
        } catch (_: Exception) { cancelService() }
    }
    private fun startGranted() {
        granted = true
        try {
            check(canStart() && IrohChatService.allowed(context))
            IrohChatService.request(context, this)
            main.postDelayed(startTimeout, 5000)
        } catch (_: Exception) { cancelService() }
    }
    internal fun serviceStarted() {
        main.removeCallbacks(startTimeout)
        pending?.resolve(state())
        pending = null
        monitor = worker.launch {
            while (isActive) {
                delay(15_000)
                val offline = lock.withLock { tunnel?.path() == "offline" || tunnel == null }
                withContext(Dispatchers.Main) {
                    if (offline || !runCatching { IrohChatService.allowed(context) }.getOrDefault(false)) cancelService()
                }
            }
        }
    }
    internal fun serviceStopped(notify: Boolean) {
        if (limit == null && pending == null) return
        main.removeCallbacks(startTimeout)
        monitor?.cancel()
        monitor = null
        granted = false
        limit = null
        val call = pending
        pending = null
        if (call != null) call.reject("Chat service unavailable.")
        else if (notify && !destroyed) notifyListeners("residencyStopped", JSObject())
    }
    private fun cancelService(notify: Boolean = true) {
        if (limit != null || pending != null) IrohChatService.cancel(this, notify)
    }
    @PluginMethod
    fun stopResidency(call: PluginCall) {
        // The caller already tracks this stop. A redundant async event could
        // otherwise clear a subsequent, explicitly started lease.
        main.post { cancelService(notify = false); call.resolve() }
    }
    @PluginMethod
    fun limitResidency(call: PluginCall) {
        main.post {
            try {
                check(resumed && IrohChatService.running(this))
                limit = duration(call)
                call.resolve()
            } catch (_: Exception) {
                cancelService()
                call.reject("Chat service unavailable.")
            }
        }
    }
    override fun handleOnResume() {
        super.handleOnResume()
        resumed = true
        tunnel?.recheck()
        if (granted && pending != null) startGranted()
    }
    override fun handleOnPause() {
        resumed = false
        super.handleOnPause()
    }
    override fun handleOnStop() {
        if (pending != null) cancelService()
        limit?.background(SystemClock.elapsedRealtime())
        try { IrohChatService.reschedule(this) } catch (_: Exception) { cancelService() }
        super.handleOnStop()
    }
    override fun handleOnStart() {
        super.handleOnStart()
        if (limit?.foreground(SystemClock.elapsedRealtime()) == false) cancelService()
        try { IrohChatService.reschedule(this) } catch (_: Exception) { cancelService() }
    }
    override fun handleOnDestroy() {
        destroyed = true
        cancelService()
        worker.launch {
            try { lock.withLock { stop() } } finally { worker.cancel() }
        }
        super.handleOnDestroy()
    }
}
