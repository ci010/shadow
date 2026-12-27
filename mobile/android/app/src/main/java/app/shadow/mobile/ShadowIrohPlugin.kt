package app.shadow.mobile

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

@CapacitorPlugin(name = "ShadowIroh")
class ShadowIrohPlugin : Plugin() {
    private val worker = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lock = Mutex()
    private var tunnel: IrohTunnel? = null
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
            tunnel?.let { put("peerId", it.peerId) }
        }
    }

    @PluginMethod
    fun close(call: PluginCall) = submit(call) {
        stop()
        null
    }

    private suspend fun stop() {
        val current = tunnel
        tunnel = null
        current?.stop()
    }

    override fun handleOnDestroy() {
        destroyed = true
        worker.launch {
            try { lock.withLock { stop() } } finally { worker.cancel() }
        }
        super.handleOnDestroy()
    }
}
