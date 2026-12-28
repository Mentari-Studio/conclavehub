package dev.conclavehub

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONObject

internal object UnifiedPushManager {
    const val ACTION_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT"
    const val ACTION_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED"
    const val ACTION_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED"
    const val ACTION_MESSAGE = "org.unifiedpush.android.connector.MESSAGE"
    const val ACTION_DISTRIBUTOR_REGISTER = "org.unifiedpush.android.distributor.REGISTER"
    const val ACTION_DISTRIBUTOR_UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER"

    private const val PREF_ENDPOINT = "up_endpoint"
    private const val PREF_DISTRIBUTOR = "up_distributor"
    private const val APPROVAL_CHANNEL = "conclavehub.approvals"

    fun currentEndpoint(prefs: SharedPreferences): String? = prefs.getString(PREF_ENDPOINT, null)?.ifBlank { null }
    fun currentDistributor(prefs: SharedPreferences): String? = prefs.getString(PREF_DISTRIBUTOR, null)?.ifBlank { null }

    fun saveEndpoint(prefs: SharedPreferences, endpoint: String?) {
        prefs.edit().putString(PREF_ENDPOINT, endpoint).apply()
    }

    fun distributors(context: Context): List<Pair<String, String>> {
        val intent = Intent(ACTION_DISTRIBUTOR_REGISTER)
        val pm = context.packageManager
        @Suppress("DEPRECATION")
        val matches = if (Build.VERSION.SDK_INT >= 33) {
            pm.queryBroadcastReceivers(intent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            pm.queryBroadcastReceivers(intent, 0)
        }
        return matches.mapNotNull { info ->
            val pkg = info.activityInfo?.packageName ?: return@mapNotNull null
            val label = runCatching { info.loadLabel(pm).toString() }.getOrDefault(pkg)
            pkg to label
        }.distinctBy { it.first }
    }

    fun register(context: Context, prefs: SharedPreferences, distributorPkg: String) {
        prefs.edit().putString(PREF_DISTRIBUTOR, distributorPkg).apply()
        val intent = Intent(ACTION_DISTRIBUTOR_REGISTER).apply {
            setPackage(distributorPkg)
            putExtra("token", context.packageName)
            putExtra("application", context.packageName)
        }
        context.sendBroadcast(intent)
    }

    fun unregister(context: Context, prefs: SharedPreferences) {
        val pkg = currentDistributor(prefs)
        if (!pkg.isNullOrBlank()) {
            val intent = Intent(ACTION_DISTRIBUTOR_UNREGISTER).apply {
                setPackage(pkg)
                putExtra("token", context.packageName)
            }
            context.sendBroadcast(intent)
        }
        prefs.edit().remove(PREF_DISTRIBUTOR).remove(PREF_ENDPOINT).apply()
    }

    /** Parses a UnifiedPush JSON payload or plain UTF-8 message into (title, body, optional tag). */
    internal fun parsePushPayload(bytes: ByteArray): Triple<String, String, String?> {
        val raw = bytes.toString(Charsets.UTF_8).trim()
        if (raw.startsWith("{")) {
            val parsed = runCatching { JSONObject(raw) }.getOrNull()
            if (parsed != null) {
                val title = parsed.optString("title").ifBlank { "ConclaveHub" }
                val body = parsed.optString("body").ifBlank { parsed.optString("message").ifBlank { "New activity" } }
                val data = parsed.optJSONObject("data")
                val tag = data?.optString("id")?.ifBlank { null }
                    ?: data?.optString("messageId")?.ifBlank { null }
                return Triple(title, body, tag)
            }
        }
        return Triple("ConclaveHub", raw.ifBlank { "New activity" }, null)
    }

    internal fun ensureApprovalChannel(manager: NotificationManager) {
        manager.createNotificationChannel(
            NotificationChannel(APPROVAL_CHANNEL, "Approvals & Decisions", NotificationManager.IMPORTANCE_HIGH)
        )
    }
}

class UnifiedPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val prefs = context.getSharedPreferences("conclavehub", Context.MODE_PRIVATE)
        val api = Api(prefs)
        when (intent.action) {
            UnifiedPushManager.ACTION_NEW_ENDPOINT -> {
                val endpoint = intent.getStringExtra("endpoint")?.trim().orEmpty()
                if (endpoint.isEmpty()) return
                UnifiedPushManager.saveEndpoint(prefs, endpoint)
                if (!api.loggedIn) return
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        runCatching {
                            api.post(
                                "api/push/mobile/register",
                                json(
                                    "token" to endpoint,
                                    "platform" to "android-unifiedpush",
                                    "deviceName" to "android-${Build.MODEL}",
                                ),
                            )
                        }
                    } finally {
                        pending.finish()
                    }
                }
            }
            UnifiedPushManager.ACTION_UNREGISTERED -> {
                val prev = UnifiedPushManager.currentEndpoint(prefs)
                UnifiedPushManager.saveEndpoint(prefs, null)
                if (!api.loggedIn || prev.isNullOrBlank()) return
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        runCatching { api.delete("api/push/mobile/register") }
                    } finally {
                        pending.finish()
                    }
                }
            }
            UnifiedPushManager.ACTION_MESSAGE -> {
                val bytes = intent.getByteArrayExtra("bytesMessage")
                    ?: intent.getStringExtra("message")?.toByteArray(Charsets.UTF_8)
                    ?: return
                val manager = context.getSystemService(NotificationManager::class.java) ?: return
                if (!manager.areNotificationsEnabled()) return
                if (Build.VERSION.SDK_INT >= 33 &&
                    context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                ) return
                UnifiedPushManager.ensureApprovalChannel(manager)
                val (title, body, tag) = UnifiedPushManager.parsePushPayload(bytes)
                val open = Intent(context, MainActivity::class.java).setAction(OPEN_ACTIVITY)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                val pi = PendingIntent.getActivity(
                    context,
                    (tag ?: body).hashCode(),
                    open,
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                )
                val notif = Notification.Builder(context, "conclavehub.approvals")
                    .setSmallIcon(R.drawable.ic_chat_notification)
                    .setContentTitle(title.take(100))
                    .setContentText(body.take(240))
                    .setStyle(Notification.BigTextStyle().bigText(body.take(500)))
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build()
                manager.notify("up:${tag ?: System.currentTimeMillis()}", 3, notif)
            }
        }
    }
}
