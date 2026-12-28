package dev.conclavehub

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import org.json.JSONObject

/**
 * Opt-in foreground sync service for Community and Pro users who want real-time
 * approval/decision/mention alerts while the screen is off without FCM.
 */
class BackgroundSyncService : Service() {
    private var stream: EventStream? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val prefs = getSharedPreferences("conclavehub", Context.MODE_PRIVATE)
        val api = Api(prefs)
        if (!isEnabled(prefs) || !api.loggedIn) {
            stopSelf()
            return START_NOT_STICKY
        }

        val manager = getSystemService(NotificationManager::class.java)
        if (manager != null) {
            manager.createNotificationChannel(
                NotificationChannel(SYNC_CHANNEL, "Background connection", NotificationManager.IMPORTANCE_MIN)
            )
            UnifiedPushManager.ensureApprovalChannel(manager)
        }
        val openApp = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(this, 0, openApp, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val ongoing = Notification.Builder(this, SYNC_CHANNEL)
            .setSmallIcon(R.drawable.ic_chat_notification)
            .setContentTitle("ConclaveHub connected")
            .setContentText("Listening for approvals and messages")
            .setOngoing(true)
            .setContentIntent(pi)
            .build()

        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(SYNC_NOTIF_ID, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(SYNC_NOTIF_ID, ongoing)
        }

        if (stream == null) {
            val seen = LinkedHashSet<String>()
            stream = api.openEvents(object : SseListener {
                override fun onEvent(name: String, data: String) {
                    val obj = runCatching { JSONObject(data) }.getOrNull() ?: return
                    if (manager == null || !manager.areNotificationsEnabled()) return
                    if (Build.VERSION.SDK_INT >= 33 &&
                        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    ) return
                    when (name) {
                        "approval:resolved" -> obj.optString("id").takeIf { it.isNotEmpty() }?.let { manager.cancel("approval:$it", 2) }
                        "decision:answered" -> obj.optString("id").takeIf { it.isNotEmpty() }?.let { manager.cancel("decision:$it", 2) }
                        "approval:pending" -> {
                            val id = obj.optString("id").ifBlank { return }
                            if (!seen.add("approval:$id")) return
                            val who = obj.optString("sessionName").ifBlank { "Agent" }
                            val body = listOfNotNull(obj.str("toolName"), obj.str("toolSummary") ?: obj.str("message"))
                                .joinToString(": ").ifBlank { "Waiting for your approval" }
                            notifyAlert(manager, "approval:$id", "$who needs approval", body)
                        }
                        "decision:pending" -> {
                            val id = obj.optString("id").ifBlank { return }
                            if (!seen.add("decision:$id")) return
                            val who = obj.optString("agentName").ifBlank { obj.optString("agentId", "Agent") }
                            val body = obj.optString("question").ifBlank { "Waiting for your decision" }
                            notifyAlert(manager, "decision:$id", "$who asks a question", body)
                        }
                    }
                    if (seen.size > 500) seen.remove(seen.first())
                }

                override fun onUnauthorized() {
                    stopSelf()
                }
            })
        }
        return START_STICKY
    }

    private fun notifyAlert(manager: NotificationManager, tag: String, title: String, body: String) {
        val open = Intent(this, MainActivity::class.java).setAction(OPEN_ACTIVITY)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(this, tag.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notif = Notification.Builder(this, "conclavehub.approvals")
            .setSmallIcon(R.drawable.ic_chat_notification)
            .setContentTitle(title.take(100))
            .setContentText(body.take(200))
            .setStyle(Notification.BigTextStyle().bigText(body.take(400)))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        manager.notify(tag, 2, notif)
    }

    override fun onDestroy() {
        stream?.close()
        stream = null
        super.onDestroy()
    }

    companion object {
        private const val PREF_ENABLED = "background_sync_enabled"
        private const val SYNC_CHANNEL = "conclavehub.sync"
        private const val SYNC_NOTIF_ID = 4101

        fun isEnabled(prefs: SharedPreferences): Boolean = prefs.getBoolean(PREF_ENABLED, false)

        fun setEnabled(context: Context, prefs: SharedPreferences, enabled: Boolean) {
            prefs.edit().putBoolean(PREF_ENABLED, enabled).apply()
            if (enabled) start(context) else stop(context)
        }

        fun start(context: Context) {
            runCatching {
                context.startForegroundService(Intent(context, BackgroundSyncService::class.java))
            }
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, BackgroundSyncService::class.java)) }
        }
    }
}
