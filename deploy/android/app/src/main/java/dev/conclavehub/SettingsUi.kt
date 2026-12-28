package dev.conclavehub

import android.animation.ValueAnimator
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.json.JSONObject

private class SettingsTab(val name: String, val icon: String, val lead: String, val memberToo: Boolean = false)

private val settingsGroups = listOf(
    "You" to listOf(
        SettingsTab("Your profile", "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8", "Your name, your avatar, and how ConclaveHub looks for you.", true),
        SettingsTab("Notifications", "M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0", "What reaches you, and where.", true),
    ),
    "AI & Agents" to listOf(
        SettingsTab("Coding CLIs", "M4 17l6-6-6-6M12 19h8", "The programs that run your agents on this computer."),
        SettingsTab("Model Providers", "M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10", "Where your agents get their models: your plans, free services, or your own keys."),
        SettingsTab("Model priority", "M10 6h11M10 12h11M10 18h11M4 4v4M3 8h2M3 11h3l-3 3h3M3 16h3v4H3", "When agents move on to the next model on their list."),
    ),
    "Connections" to listOf(
        SettingsTab("Computers", "M3 4h18v12H3zM8 20h8M12 16v4", "The computers your agents can run on."),
        SettingsTab("Remote access", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M2 12h20M12 2c6 6 6 14 0 20M12 2c-6 6-6 14 0 20", "Open ConclaveHub from your phone or another computer."),
    ),
    "Workspace" to listOf(
        SettingsTab("Announcement", "M3 11l15-6v14L3 13zM7 14.5V19a2 2 0 0 0 4 0v-3M21 10v4", "A banner everyone sees at the top of the app."),
    ),
    "Security & Privacy" to listOf(
        SettingsTab("Safety", "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10M9 12l2 2 4-4", "What agents may not do, and how to stop them."),
        SettingsTab("Backups", "M3 4h18v5H3zM5 9v11h14V9M10 13h4", "Save a copy of your data, or restore one."),
    ),
    "System" to listOf(
        SettingsTab("App updates", "M12 3v12M7 10l5 5 5-5M4 21h16", "The version of this app.", true),
        SettingsTab("Setup", "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5", "Go through the first setup again. Nothing is deleted; every step can be skipped."),
    ),
)

private fun settingsFor(admin: Boolean) =
    settingsGroups.map { (group, tabs) -> group to tabs.filter { admin || it.memberToo } }.filter { it.second.isNotEmpty() }

internal fun visibleSettingsTabs(admin: Boolean): List<String> = settingsFor(admin).flatMap { it.second }.map { it.name }

@Composable
internal fun SettingsScreen(api: Api, nav: Nav, account: Account, focused: Boolean, start: String? = null, profileChanged: (JSONObject) -> Unit) {
    val groups = remember(account.admin) { settingsFor(account.admin) }
    val tabs = groups.flatMap { it.second }
    var picked by remember(tabs.size, start) { mutableStateOf(start?.takeIf { name -> tabs.any { it.name == name } }) }
    val current = tabs.find { it.name == picked } ?: tabs.first()
    WorkSplit(picked != null, { picked = null }, "Settings", { modifier ->
        WorkNav("Settings", null, {}, modifier) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                groups.forEach { (group, items) ->
                    Text(group, Modifier.padding(start = 16.dp, top = 10.dp, bottom = 4.dp), color = Web.muted,
                        style = webText(12, androidx.compose.ui.text.font.FontWeight.SemiBold, 16))
                    items.forEach { tab ->
                        val on = tab == current
                        WorkNavItem(tab.name, "", on, { picked = tab.name }) {
                            WebIcon(tab.icon, if (on) Web.accent else Web.muted, Modifier.size(18.dp))
                        }
                    }
                }
            }
        }
    }) {
        key(current.name) {
            WorkColumn(Modifier.widthIn(max = 920.dp).fillMaxSize().imePadding()) {
                WorkPageHeading(current.name, current.lead, if (current.name != "Setup") null else ({
                    WorkButton("Open setup", primary = true) { nav.push(Screen.Setup) }
                }))
                when (current.name) {
                    "Your profile" -> {
                        ProfileForm(api, nav, account, onSaved = { profileChanged(it) })
                        AppearanceSettings(api, focused)
                    }
                    "Coding CLIs" -> CodingAgentsForm(api, nav, account.admin)
                    "Model Providers" -> ModelsForm(api, nav)
                    "Model priority" -> {
                        val usage = workData(nav, api) { api.get("api/agents/usage").rows() }
                        QuotaFloors(api, nav, usage.value.orEmpty())
                        Meta("The order of models for one agent is on that agent's page.")
                    }
                    "Computers" -> MemberComputerForm(api, nav)
                    "Safety" -> SafetySettings(api, nav, account.admin)
                    "Remote access" -> RemoteAccessSettings(api, nav)
                    "Backups" -> BackupSettings(api, nav, account.admin)
                    "Announcement" -> AnnouncementSettings(api, nav, account.admin)
                    "Notifications" -> NotificationSettings(api, nav, focused)
                    "App updates" -> AppUpdatesSettings(api)
                }
            }
        }
    }
}

@Composable
private fun SafetySettings(api: Api, nav: Nav, admin: Boolean) {
    val agents = if (admin) workData(nav, api) { api.get("api/agents").rows() } else null
    val settings = workData(nav, api) { JSONObject(api.get("api/settings")) }
    val estop = if (admin) workData(nav, api, api.estopRevision) { JSONObject(api.get("api/agents/estop")) } else null
    listOfNotNull(agents?.error, settings.error, estop?.error).forEach { ErrorBanner(it) }
    var confirm by remember { mutableStateOf(false) }
    val list = agents?.value.orEmpty()
    val held = list.isNotEmpty() && list.all { it.optJSONObject("permissions")?.optBoolean("autoApproveSkills", true) == false }
    val stopped = estop?.value?.optBoolean("active") == true
    var busyLabel by remember { mutableStateOf("Saving…") }
    WithWorkActions(nav) { state, run ->
        fun stop(on: Boolean) {
            busyLabel = if (on) "Stopping…" else "Resuming…"
            run {
                api.post("api/agents/estop", json("on" to on))
                api.estopRevision++
                state.status = if (on) "Agents stopped. Turn off Emergency stop to allow work again."
                    else "Emergency stop is off. Agents can work again."
            }
        }
        if (state.busy) Meta(busyLabel)
        val context = androidx.compose.ui.platform.LocalContext.current
        val prefs = remember { context.getSharedPreferences("conclavehub", android.content.Context.MODE_PRIVATE) }
        var appLock by remember { mutableStateOf(isAppLockEnabled(prefs)) }
        val deviceLockReady = remember { canUseDeviceLock(context) }
        WorkBox(Modifier.fillMaxWidth()) {
            CheckLabel("Require biometric or device PIN on launch", appLock, enabled = deviceLockReady) { enabled ->
                appLock = enabled
                setAppLockEnabled(prefs, enabled)
            }
            Meta(if (deviceLockReady) "Locks ConclaveHub with your phone's fingerprint, face, or PIN." else "Set a screen lock in Android Settings to enable.")
        }
        WorkGrid(listOf("skills", "delegation", "voice", "stop")) { control, modifier ->
            WorkBox(modifier) {
                when (control) {
                    "skills" -> {
                        CheckLabel("New skills stay off until I approve them", held, enabled = admin && !state.busy && list.isNotEmpty()) { hold ->
                            busyLabel = "Saving…"
                            run {
                                val failed = mutableListOf<String>()
                                for (agent in list) {
                                    val permissions = agent.optJSONObject("permissions") ?: JSONObject()
                                    val updated = JSONObject(permissions.toString()).put("autoApproveSkills", !hold)
                                    try {
                                        api.patch("api/agents/${enc(agent.id())}", json("permissions" to updated))
                                    } catch (_: ApiFailure) {
                                        failed.add(agent.optString("name"))
                                    }
                                }
                                if (failed.isEmpty()) state.status = if (hold) "Saved. New skills will wait under Skills → Waiting for OK."
                                    else "Saved. New skills can be used immediately."
                                else state.error = "Not saved for ${failed.joinToString(", ")}. Try saving again."
                                agents?.reload()
                            }
                        }
                        Meta("Every agent: a skill it writes waits under Skills → Waiting for OK. Set per agent on its page.")
                    }
                    "delegation" -> {
                        CheckLabel("Agents may delegate only inside their org chart", true, enabled = false) {}
                        Meta("Always on: the server refuses a hand-off to anyone the chart does not allow.")
                    }
                    "voice" -> {
                        CheckLabel("Voice dictation through Claude", settings.value?.optBoolean("claudeVoiceEnabled") == true,
                            enabled = admin && settings.value != null && !state.busy) {
                            busyLabel = "Saving…"
                            run {
                                api.put("api/settings", json("claudeVoiceEnabled" to it))
                                state.status = if (it) "Saved. Voice dictation is on." else "Saved. Voice dictation is off."
                                settings.reload()
                            }
                        }
                        Meta("Off for security unless you need it. Self-update runs only when triggered in Web Settings.")
                    }
                    else -> {
                        CheckLabel("Emergency stop", stopped, enabled = admin && estop?.value != null && !state.busy) {
                            if (it) confirm = true else stop(false)
                        }
                        Meta("Stops every agent until you turn it off.")
                    }
                }
            }
        }
        if (confirm) ConfirmWork("Stop every agent now? No new work starts until you turn it off.",
            "Emergency stop", { confirm = false }) { stop(true) }
    }
}

@Composable
private fun RemoteAccessSettings(api: Api, nav: Nav) {
    val uri = LocalUriHandler.current
    val status = workData(nav, api) { JSONObject(api.get("api/tunnel/status")) }
    WorkResult(status) { value ->
        WorkBox {
            val url = value.str("url")
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Tunnel", Modifier.width(120.dp), color = Web.muted)
                if (value.optBoolean("running")) {
                    Text(if (url == null) "running" else "running ·")
                    if (url != null) QuietButton({ openWebUrl(uri, url) }, modifier = Modifier.weight(1f, fill = false)) { Text(url) }
                } else Text("off")
            }
            Facts("Login" to if (value.optBoolean("loginConfigured")) "password set" else "no password: anyone with the link gets in")
            Meta("Manage tunnel settings in ConclaveHub Web Settings → Remote access.")
            WorkButton("Open Web Settings", primary = true) { openWebUrl(uri, "${api.baseUrl}/settings?tab=Remote%20access") }
        }
    }
}

@Composable
private fun BackupSettings(api: Api, nav: Nav, admin: Boolean) {
    val backups = workData(nav, api) { JSONObject(api.get("api/config-backups")) }
    WorkResult(backups) { data ->
        val settings = data.optJSONObject("settings")
        Meta("Settings are copied to ${data.optString("dir")} when they change. Keeps ${settings?.optInt("keepCount")} copies, ${settings?.optInt("keepDays")} days.")
        var restore by remember { mutableStateOf<JSONObject?>(null) }
        var pending by remember { mutableStateOf("") }
        WithWorkActions(nav, showFeedback = false) { state, run ->
            WorkButton("Back up now", primary = true, enabled = admin && !state.busy) {
                pending = "Backing up…"
                run {
                    api.post("api/config-backups")
                    backups.reload()
                    state.status = "Backed up. The new copy appears below."
                }
            }
            if (state.busy) Meta(pending)
            WorkFeedback(state)
            val rows = data.rows("backups").take(20)
            if (rows.isEmpty()) Meta("No backups yet. Use Back up now to save a copy of your settings.")
            WorkGrid(rows) { backup, modifier ->
                WorkBox(modifier) {
                    val date = dateTime(backup.optLong("createdAt"))
                    Strong(date)
                    Meta(backup.optString("reason") + " · " + backup.rows("files").joinToString(", ") { it.optString("name") })
                    Box(Modifier.semantics { contentDescription = "Restore $date" }) {
                        WorkButton("Restore", enabled = admin && !state.busy) { restore = backup }
                    }
                }
            }
            restore?.let { backup ->
                val date = dateTime(backup.optLong("createdAt"))
                ConfirmWork("Restore the settings from $date? A copy of the current ones is taken first.", "Restore",
                    { restore = null }) {
                    pending = "Restoring…"
                    run {
                        api.post("api/config-backups/${enc(backup.id())}/restore")
                        backups.reload()
                        state.status = "Restored the backup from $date. The previous settings were backed up first."
                    }
                }
            }
        }
    }
}

private val themeOptions = listOf("light" to "Light", "dark" to "Dark", "system" to "Follow system")
private val zoomOptions = listOf("0.9" to "Small", "1" to "Normal", "1.15" to "Large")
private val qualityOptions = listOf(
    "ultra" to "Ultra (60 fps)", "high" to "High (30 fps)", "medium" to "Medium (15 fps)",
    "low" to "Low (5 fps)", "avatar" to "Avatar only",
)

private fun Api.setAppearance(key: String, value: String) {
    saveDeviceText(key, value)
    appearanceRevision++
}

@Composable
private fun AppearanceSettings(api: Api, focused: Boolean) {
    var theme by remember { mutableStateOf(api.globalText("theme") ?: api.deviceText("theme") ?: "system") }
    var zoom by remember { mutableStateOf(api.deviceText("textZoom") ?: "1") }
    var collapse by remember { mutableStateOf(api.deviceInt("collapseImages") == 1) }
    var previews by remember { mutableStateOf(api.deviceText("linkPreviews") != "0") }
    var quality by remember { mutableStateOf(api.deviceText("characterQuality") ?: "high") }
    var face by remember { mutableStateOf(api.deviceText("avatarStyle") ?: avatarStyles.first()) }
    val reduced = remember(focused) { !ValueAnimator.areAnimatorsEnabled() }
    var saved by remember { mutableStateOf(false) }
    Meta(if (saved) "Saved on this device." else "Kept on this device.")
    val cards: List<@Composable (Modifier) -> Unit> = listOf(
        { modifier -> WorkBox(modifier) {
                Strong("Theme")
                SettingsRadios(themeOptions, theme) { theme = it; saved = true; api.saveGlobalText("theme", it); api.setAppearance("theme", it) }
        } },
        { modifier -> WorkBox(modifier) {
                Strong("Text size")
                SettingsRadios(zoomOptions, zoom) { zoom = it; saved = true; api.setAppearance("textZoom", it) }
        } },
        { modifier -> WorkBox(modifier) {
                Strong("Messages")
                CheckLabel("Show link previews", previews) {
                    previews = it
                    saved = true; api.setAppearance("linkPreviews", if (it) "1" else "0")
                }
                CheckLabel("Collapse image previews by default", collapse) {
                    collapse = it
                    saved = true
                    api.saveDeviceInt("collapseImages", if (it) 1 else 0)
                }
        } },
        { modifier -> WorkBox(modifier) {
                Strong("Character quality")
                SettingsRadios(qualityOptions, if (reduced) "avatar" else quality, enabled = !reduced) {
                    quality = it
                    saved = true; api.setAppearance("characterQuality", it)
                }
                if (reduced) Meta("Reduced motion is on.")
        } },
    )
    WorkGrid(cards) { card, modifier -> card(modifier) }
    Section("Face style for new agents")
    Actions {
        avatarStyles.forEach { style ->
            FacePick(api, style, "ConclaveHub", style, face == style) { face = style; saved = true; api.setAppearance("avatarStyle", style) }
        }
    }
}

@Composable
private fun SettingsRadios(options: List<Pair<String, String>>, selected: String, enabled: Boolean = true,
                           select: (String) -> Unit) {
    Actions {
        options.forEach { (id, label) ->
            Row(Modifier.heightIn(min = 44.dp).selectable(id == selected, enabled = enabled, role = Role.RadioButton) { select(id) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                RadioButton(id == selected, onClick = null, enabled = enabled)
                Text(label, color = if (enabled) Web.text else Web.muted)
            }
        }
    }
}

@Composable
private fun AnnouncementSettings(api: Api, nav: Nav, admin: Boolean) {
    if (!admin) {
        Meta("Only an admin can set the announcement.")
        return
    }
    val announcement = workData(nav, api) {
        api.get("api/announcement").takeUnless { it == "null" }?.let(::JSONObject) ?: JSONObject()
    }
    WorkResult(announcement) { current ->
        var draft by remember(current) { mutableStateOf(current.optString("text")) }
        WorkBox {
            Strong("Announcement banner")
            Meta("One line under the header for everyone, for example planned downtime. Empty removes it.")
            WithWorkActions(nav) { state, run ->
                WorkField("Announcement banner", draft, enabled = !state.busy) { draft = it.take(300) }
                fun save(text: String) = run {
                    api.put("api/announcement", json("text" to text))
                    state.status = if (text.isBlank()) "Removed." else "Shown to everyone. Reload a page to see it."
                    api.announcementRevision++
                    announcement.reload()
                }
                Actions {
                    WorkButton(if (state.busy) "Saving…" else "Save", primary = true, enabled = !state.busy) { save(draft) }
                    if (current.str("text") != null) WorkButton("Remove", enabled = !state.busy) { save("") }
                }
            }
        }
    }
}

@Composable
private fun AppUpdatesSettings(api: Api) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    val current = remember { OtaUpdater.currentVersion(context) }
    val st = OtaUpdater.state

    WorkBox {
        Strong("Installed version")
        Meta("${current.versionName} (build ${current.versionCode})")
        if (!BuildConfig.OTA_ENABLED) {
            Meta("Installed via Google Play. Updates arrive automatically through the Play Store.")
            return@WorkBox
        }
        when (st) {
            is OtaState.Idle -> Meta("Tap Check for updates to see if a newer APK is hosted on this server.")
            is OtaState.Checking -> Meta("Checking for updates…")
            is OtaState.UpToDate -> Meta("You are on the latest version.")
            is OtaState.Available -> {
                Strong("Update available: ${st.release.versionName} (build ${st.release.versionCode})")
                if (st.release.releaseNotes.isNotBlank()) Meta(st.release.releaseNotes)
                val mb = "%.1f MB".format(st.release.sizeBytes / (1024.0 * 1024.0))
                Meta("Size: $mb")
            }
            is OtaState.NeedsPermission -> {
                Meta("Allow ConclaveHub to install unknown apps in Android Settings, then tap Download & install again.")
            }
            is OtaState.Downloading -> {
                val pct = if (st.total > 0) " (${(st.bytes * 100 / st.total).coerceIn(0, 100)}%)" else ""
                Meta("Downloading ${st.release.versionName}$pct…")
            }
            is OtaState.Installing -> Meta("Opening system installer…")
            is OtaState.Installed -> Meta("Update installed.")
            is OtaState.Failed -> ErrorBanner(st.message)
        }
        Actions {
            val busy = st is OtaState.Checking || st is OtaState.Downloading || st is OtaState.Installing
            WorkButton(if (st is OtaState.Checking) "Checking…" else "Check for updates", enabled = !busy) {
                scope.launch { OtaUpdater.check(api, context, silent = false) }
            }
            val actionable = when (st) {
                is OtaState.Available -> st.release
                is OtaState.NeedsPermission -> st.release
                is OtaState.Failed -> st.release
                else -> null
            }
            if (actionable != null) {
                WorkButton("Download & install", primary = true, enabled = !busy) {
                    scope.launch { OtaUpdater.downloadAndInstall(api, context, actionable) }
                }
            }
        }
    }
}
