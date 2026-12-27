package app.shadow.mobile

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

// Same duration set as the WebView. -1 has no app deadline. Background
// transitions are idempotent and sleep counts against the elapsed budget.
internal class ChatLimit(val ms: Long) {
    init { require(ms in listOf(-1L, 30_000L, 60_000L, 300_000L, 900_000L, 1_800_000L, 3_600_000L, 7_200_000L)) }
    var deadline: Long? = null
        private set
    fun background(now: Long) { if (deadline == null && ms > 0) deadline = now + ms }
    fun expired(now: Long) = deadline?.let { now >= it } ?: false
    fun foreground(now: Long): Boolean {
        if (expired(now)) return false
        deadline = null
        return true
    }
}

/** One process-local, user-started lease for the already open chat tunnel.
 * All state is confined to Android's main thread. No grants or chat data. */
class IrohChatService : Service() {
    companion object {
        private const val CHANNEL = "chat_connection"
        private const val STOP = "app.shadow.mobile.STOP_CHAT_SERVICE"
        private const val ID = 4810
        private var service: IrohChatService? = null
        private var requested: ShadowIrohPlugin? = null
        private var serial = 0L

        internal fun request(context: Context, plugin: ShadowIrohPlugin) {
            check(requested == null)
            requested = plugin
            // Only called with a visible activity. A normal service start can
            // safely be cancelled before delivery; promote immediately below.
            checkNotNull(context.startService(Intent(context, IrohChatService::class.java).putExtra("id", ++serial)))
        }
        internal fun cancel(plugin: ShadowIrohPlugin, notify: Boolean) {
            // A running service exclusively owns completion. If permission or
            // start delivery is pending, invalidate the request here instead.
            if (requested === plugin) {
                service?.let { it.finish(notify); return }
                requested = null
            }
            plugin.serviceStopped(notify)
        }
        internal fun running(plugin: ShadowIrohPlugin) = requested === plugin && service != null
        internal fun reschedule(plugin: ShadowIrohPlugin) {
            if (requested === plugin) service?.schedule(plugin.limit?.deadline)
        }
        internal fun allowed(context: Context): Boolean {
            val manager = checkNotNull(context.getSystemService(NotificationManager::class.java))
            if (!manager.areNotificationsEnabled()) return false
            if (Build.VERSION.SDK_INT >= 26) {
                if (manager.getNotificationChannel(CHANNEL) == null) {
                    manager.createNotificationChannel(NotificationChannel(CHANNEL, context.getString(R.string.chat_service), NotificationManager.IMPORTANCE_LOW))
                }
                if ((manager.getNotificationChannel(CHANNEL)?.importance ?: 0) <= NotificationManager.IMPORTANCE_NONE) return false
            }
            return true
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val alarm = AlarmManager.OnAlarmListener { expire() }
    private val timeout = Runnable { expire() }
    private fun expire() {
        if (service === this && requested?.limit?.expired(SystemClock.elapsedRealtime()) == true) finish()
    }
    private fun schedule(deadline: Long?) {
        handler.removeCallbacks(timeout)
        val alarms = getSystemService(AlarmManager::class.java)
        alarms?.cancel(alarm)
        if (deadline == null) return
        handler.postDelayed(timeout, (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0))
        // Inexact non-waking fallback across sleep. No exact-alarm permission,
        // wake lock, or attempt to override Doze.
        alarms?.set(AlarmManager.ELAPSED_REALTIME, deadline, CHANNEL, alarm, handler)
    }

    override fun onBind(intent: Intent?) = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val plugin = requested
        if (plugin == null) {
            finish()
        } else if (intent == null || intent.getLongExtra("id", 0) != serial) {
            // Ignore queued actions from a previous lease.
            return START_NOT_STICKY
        } else if (intent.action == STOP) {
            finish()
        } else {
            try {
                check(plugin.canStart() && allowed(this))
                val immutable = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
                val stop = PendingIntent.getService(this, serial.toInt(),
                    Intent(this, IrohChatService::class.java).setAction(STOP).putExtra("id", serial), immutable)
                val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), immutable)
                val notification = NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(R.drawable.ic_chat_service)
                    .setContentTitle(getString(R.string.chat_service))
                    .setContentText(getString(R.string.chat_service_detail))
                    .setContentIntent(open).setDeleteIntent(stop).setOngoing(true).setSilent(true)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .addAction(0, getString(R.string.chat_service_stop), stop).build()
                ServiceCompat.startForeground(this, ID, notification,
                    if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0)
                service = this
                plugin.serviceStarted()
            } catch (_: Exception) { finish() }
        }
        return START_NOT_STICKY
    }

    private fun release(notify: Boolean = true) {
        runCatching { schedule(null) }
        val plugin = requested
        service = null
        requested = null
        plugin?.serviceStopped(notify)
    }
    private fun finish(notify: Boolean = true) {
        release(notify)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
    override fun onDestroy() {
        if (service === this) release()
        super.onDestroy()
    }
    override fun onTimeout(startId: Int, fgsType: Int) = finish()
}
