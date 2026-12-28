package app.shadow.mobile

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.ProgressBar
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import java.io.File
import kotlin.coroutines.resume

/** Only native dialogs can approve a download. The bridge accepts no URL, APK or install command. */
@CapacitorPlugin(name = "ShadowUpdates")
class ShadowUpdatesPlugin : Plugin() {
    private val scope = MainScope()
    private val resumed = MutableStateFlow(false)
    private val prefs by lazy { context.getSharedPreferences("shadow-updates", 0) }
    private val automatic get() = prefs.getBoolean("automatic", true)
    private var started = false
    private var manual = false
    private var job: Job? = null
    private var dialog: AlertDialog? = null

    @PluginMethod fun status(call: PluginCall) {
        call.resolve(JSObject().apply {
            put("version", BuildConfig.VERSION_NAME)
            put("automatic", automatic)
        })
    }

    @PluginMethod fun setAutomatic(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: return call.reject("Expected enabled")
        prefs.edit().putBoolean("automatic", enabled).apply()
        call.resolve()
    }

    @PluginMethod fun check(call: PluginCall) {
        scope.launch {
            android.widget.Toast.makeText(context, R.string.update_checking, android.widget.Toast.LENGTH_SHORT).show()
            startCheck(true)
        }
        call.resolve()
    }

    override fun handleOnResume() {
        super.handleOnResume()
        resumed.value = true
        if (!started) {
            started = true
            if (automatic) startCheck(false)
        }
    }

    override fun handleOnPause() {
        resumed.value = false
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        scope.cancel()
        dialog?.dismiss()
        super.handleOnDestroy()
    }

    private suspend fun foreground() {
        resumed.first { it }
        if (activity.isFinishing || activity.isDestroyed) throw CancellationException()
    }

    private suspend fun prompt(title: String, text: String, action: Int? = null): Boolean {
        foreground()
        return suspendCancellableCoroutine { answer ->
            val builder = AlertDialog.Builder(activity).setTitle(title).setMessage(text)
                .setPositiveButton(action ?: android.R.string.ok) { _, _ -> answer.resume(true) }
                .setOnCancelListener { answer.resume(false) }
            if (action != null) builder.setNegativeButton(R.string.update_later) { _, _ -> answer.resume(false) }
            dialog = builder.show()
        }
    }

    private fun startCheck(requested: Boolean) {
        if (job?.isActive == true) {
            if (requested) manual = true
            return
        }
        manual = requested
        job = scope.launch {
            var confirmed = false
            try {
                val release = withContext(Dispatchers.IO) { UpdateSource.latest() }
                foreground()
                if (!manual && !automatic) return@launch
                if (release == null) {
                    if (manual) prompt("Shadow ${BuildConfig.VERSION_NAME}", context.getString(R.string.update_current))
                    return@launch
                }
                val details = context.getString(R.string.update_details, BuildConfig.VERSION_NAME, release.bytes / 1048576.0)
                confirmed = prompt(context.getString(R.string.update_title, release.version),
                    listOf(details, release.notes).filter { it.isNotBlank() }.joinToString("\n\n"), R.string.update_download)
                if (confirmed) downloadAndInstall(release)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                ensureActive()
                if (confirmed || manual) {
                    val reason = when {
                        error is UpdateSource.SignerMismatch -> R.string.update_signer
                        !confirmed -> R.string.update_check_error
                        else -> R.string.update_error
                    }
                    prompt("Shadow", context.getString(reason))
                }
            } finally {
                // A cancelled network read may finish after the user has already retried.
                if (job === coroutineContext.job) {
                    dialog?.dismiss()
                    dialog = null
                }
            }
        }
    }

    private suspend fun downloadAndInstall(release: AndroidRelease) {
        val task = currentCoroutineContext().job
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal)
        val progress = AlertDialog.Builder(activity).setTitle(R.string.update_downloading).setView(bar)
            .setNegativeButton(android.R.string.cancel) { _, _ -> task.cancel() }
            .setOnCancelListener { task.cancel() }.show()
        dialog = progress
        val directory = File(context.cacheDir, "shadow-updates").apply { mkdirs() }
        val file = File.createTempFile("shadow-", ".apk", directory)
        var handedOff = false
        try {
            try {
                withContext(Dispatchers.IO) {
                    directory.listFiles()?.filter { it != file && it.lastModified() < System.currentTimeMillis() - 86400000 }
                        ?.forEach { it.delete() }
                    var previous = -1
                    UpdateSource.download(release, file) { percent ->
                        task.ensureActive()
                        if (percent != previous) {
                            previous = percent
                            bar.post { bar.progress = percent; progress.setTitle(context.getString(R.string.update_percent, percent)) }
                        }
                    }
                    UpdateSource.verify(context.packageManager, file, release)
                }
            } finally { progress.dismiss() }
            foreground()
            if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
                if (!prompt("Shadow", context.getString(R.string.update_permission), R.string.update_settings)) return
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
                resumed.first { !it }
                foreground()
                if (!context.packageManager.canRequestPackageInstalls()) return
            }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            activity.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            handedOff = true
        } finally {
            if (!handedOff) file.delete()
        }
    }
}
