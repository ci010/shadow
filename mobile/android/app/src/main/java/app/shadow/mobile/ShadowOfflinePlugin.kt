package app.shadow.mobile

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.util.UUID

@CapacitorPlugin(name = "ShadowOffline")
class ShadowOfflinePlugin : Plugin() {
    private val queue = OfflineQueue.shared
    private val main = Handler(Looper.getMainLooper())
    private lateinit var store: OfflineStore
    private lateinit var launcher: ActivityResultLauncher<Intent>
    @Volatile private var destroyed = false
    private var resumed = false
    private class Request(val call: PluginCall, val scope: String, val ticket: Long) {
        val confirmation = OfflineConfirmation(ticket)
    }
    private var pending: Request? = null

    override fun load() {
        store = OfflineStore(context.applicationContext)
        // No restored approval or saved PluginCall after process/activity recreation.
        launcher = activity.activityResultRegistry.register(
            "ShadowOffline-${UUID.randomUUID()}", ActivityResultContracts.StartActivityForResult()
        ) { result ->
            val request = pending ?: return@register
            request.confirmation.result(result.resultCode == Activity.RESULT_OK)
            afterResult(request, 40)
        }
    }

    private fun reject(call: PluginCall) = call.reject("Offline storage unavailable.", "OFFLINE_FAILED")
    private fun scope(call: PluginCall) = OfflineEnvelope.requireScope(call.data.opt("scope"))
    private fun result(value: String?) = JSObject().apply { put("value", value ?: JSONObject.NULL) }

    private fun online(call: PluginCall, operation: (Long, String) -> JSObject?) {
        val ticket = queue.generation
        queue.submit {
            try {
                check(!destroyed && ticket == queue.generation)
                val response = operation(ticket, scope(call))
                check(!destroyed && ticket == queue.generation)
                if (response == null) call.resolve() else call.resolve(response)
            } catch (_: Exception) { reject(call) }
        }
    }

    @PluginMethod
    fun write(call: PluginCall) = online(call) { ticket, scope ->
        queue.checkWrite(ticket, scope)
        store.write(scope, call.data.opt("value"))
        null
    }

    // Trusted online session only. The bridge caller owns server authorization.
    @PluginMethod
    fun read(call: PluginCall) = online(call) { ticket, scope ->
        queue.authorize(ticket, null)
        val response = result(store.read(scope))
        queue.authorize(ticket, scope)
        response
    }

    @PluginMethod
    fun remove(call: PluginCall) {
        val target = try { scope(call) } catch (_: Exception) { return reject(call) }
        erase(call, target)
    }

    @PluginMethod
    fun clear(call: PluginCall) = erase(call, null)

    private fun erase(call: PluginCall, target: String?) {
        queue.invalidate(target) {
            try {
                if (target == null) store.clear() else store.remove(target)
                call.resolve()
            } catch (_: Exception) { reject(call) }
        }
    }

    private fun foreground() = !destroyed && resumed && !activity.isFinishing &&
        !activity.isDestroyed && activity.hasWindowFocus()

    private fun keyguard() = checkNotNull(context.getSystemService(KeyguardManager::class.java))

    // Platform credential activity works back to API 24, with no biometric permission
    // or custom PIN input. The system may pause/stop this activity during confirmation.
    @Suppress("DEPRECATION")
    @PluginMethod
    fun unlock(call: PluginCall) {
        val ticket = queue.generation
        main.post {
            try {
                check(pending == null && foreground() && ticket == queue.generation)
                val request = Request(call, scope(call), ticket)
                val manager = keyguard()
                check(manager.isDeviceSecure && !manager.isDeviceLocked)
                val intent = checkNotNull(manager.createConfirmDeviceCredentialIntent(null, null))
                pending = request
                launcher.launch(intent)
            } catch (_: Exception) {
                if (pending?.call === call) pending = null
                reject(call)
            }
        }
    }

    private fun allowed(request: Request): OfflineConfirmation.Step = try {
        val manager = keyguard()
        request.confirmation.step(queue.generation, foreground() && !manager.isDeviceLocked, manager.isDeviceSecure)
    } catch (_: Exception) { OfflineConfirmation.Step.DENY }

    private fun afterResult(request: Request, retries: Int) {
        if (pending !== request) return
        when (allowed(request)) {
            OfflineConfirmation.Step.DENY -> finish(request, null)
            OfflineConfirmation.Step.WAIT -> {
                // Bound the transition from the system UI; don't await an arbitrary future resume.
                if (retries == 0) finish(request, null)
                else main.postDelayed({ afterResult(request, retries - 1) }, 50)
            }
            OfflineConfirmation.Step.READ -> queue.submit {
                val response = try {
                    check(!destroyed && queue.generation == request.ticket)
                    result(store.read(request.scope))
                } catch (_: Exception) { null }
                main.post { finish(request, response) }
            }
        }
    }

    private fun finish(request: Request, response: JSObject?) {
        if (pending !== request) return
        pending = null
        if (response != null && allowed(request) == OfflineConfirmation.Step.READ) request.call.resolve(response)
        else reject(request.call)
    }

    override fun handleOnResume() {
        super.handleOnResume()
        resumed = true
    }

    override fun handleOnPause() {
        resumed = false
        pending?.confirmation?.pause()
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        destroyed = true
        pending?.let { finish(it, null) }
        launcher.unregister()
        super.handleOnDestroy()
    }
}
