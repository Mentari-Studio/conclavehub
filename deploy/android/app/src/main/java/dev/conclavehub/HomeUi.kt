package dev.conclavehub

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

@Composable
internal fun HomeScreen(api: Api, name: String, workspaces: List<Workspace>?, error: String?, unread: Map<String, Int>,
                        nav: Nav, live: Live, admin: Boolean = true) {
    var host by remember { mutableStateOf<String?>(null) }
    var agents by remember { mutableStateOf<Map<String, Agent>>(emptyMap()) }
    var hideGuide by remember { mutableStateOf(api.deviceText("hideGuide") == "1") }
    val rooms = rememberThreadLive(api, nav, live, admin).values.filter { it.live }
    val uri = androidx.compose.ui.platform.LocalUriHandler.current
    LaunchedEffect(api, admin) {
        if (!admin) return@LaunchedEffect
        apiAttempt(nav, {}) { JSONObject(api.get("api/member")) }?.let {
            if (it.optBoolean("configured")) host = it.str("hostUrl")
        }
        if (host != null) return@LaunchedEffect
        launch { apiAttempt(nav, {}) { Parse.agents(api.get("api/agents")).associateBy { it.id } }?.let { agents = it } }
    }
    val hostUrl = host
    if (hostUrl != null) {
        Page("This computer works for a host") {
            Text("It is a member of the host at $hostUrl. Your workspaces, agents and chat live there.")
            QuietButton({ openWebUrl(uri, hostUrl) }) { Text("Open the host's page") }
            Text("Keep ConclaveHub running here so the host can send it work.", color = Web.muted)
        }
        return
    }
    val create: @Composable () -> Unit = {
        PrimaryButton({ nav.push(Screen.NewWorkspace) }) { Text("+ Create a new workspace") }
    }
    Page("Welcome back" + if (name.isBlank()) "" else ", $name",
        lead = if (admin) "Open a workspace, or make a new one for another project." else "Open a workspace to chat.",
        action = if (admin && !workspaces.isNullOrEmpty()) create else null) {
        error?.let { ErrorBanner(it) }
        if (workspaces == null && error == null) Text("Loading…", color = Web.muted)
        if (workspaces != null) {
            if (workspaces.isEmpty()) {
                EmptyBox("No workspaces yet",
                    if (admin) "A workspace brings a project folder, agents and chat together." else "An admin adds you to a workspace; it shows up here.",
                    if (admin) create else null)
            } else {
                Section("Your workspaces")
                workspaces.sortedByDescending { api.deviceLong("opened:${it.id}") }.forEach { ws ->
                    WorkspaceRow(api, ws, agents, unread[ws.id] ?: 0, rooms.any { it.key.startsWith(ws.id + ":") }) { nav.push(Screen.Space(ws)) }
                }
            }
            if (admin) {
                val total = unread.values.sum()
                WorkGrid(listOf(
                    Stat("Workspaces", workspaces.size.toString(), if (total > 0) "$total unread" else "All caught up"),
                    Stat("Agents", agents.size.toString(), "Manage team →", Screen.Global(Destination.Agents)),
                    Stat("Live Rooms", rooms.size.toString(), if (rooms.isNotEmpty()) "Active now" else "None running"),
                    Stat("Quick tools", "Tasks", "Open task board →", Screen.Global(Destination.Tasks)),
                ), minWidth = 150) { stat, modifier -> StatCard(stat, modifier, nav) }
                if (!hideGuide) QuickGuide { hideGuide = true; api.saveDeviceText("hideGuide", "1") }
            }
        }
    }
}

private data class Stat(val label: String, val value: String, val note: String, val opens: Screen? = null)

@Composable
private fun StatCard(stat: Stat, modifier: Modifier, nav: Nav) {
    Column(modifier.border(Web.stroke, Web.border, Web.panel)
        .then(if (stat.opens != null) Modifier.clickable(role = Role.Button) { nav.push(stat.opens) } else Modifier).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Meta(stat.label)
        Text(stat.value, style = MaterialTheme.typography.headlineMedium)
        Meta(stat.note, if (stat.opens != null) Web.accent else Web.muted)
    }
}

@Composable
private fun QuickGuide(hide: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(Web.accentSoft, Web.panel).padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("New to ConclaveHub? Start here in 3 steps", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            QuietButton(hide) { Text("Got it, hide") }
        }
        listOf("1. Open a workspace:" to "Each workspace connects to a project folder and its own #general chat.",
            "2. Talk to your AI team:" to "Message #general normally, or type @name to ask a specific agent.",
            "3. Watch the work:" to "When an agent hands work out, the thread shows it live. Watch live follows along.").forEach { (step, text) ->
            Text(androidx.compose.ui.text.buildAnnotatedString {
                pushStyle(androidx.compose.ui.text.SpanStyle(fontWeight = FontWeight.SemiBold)); append(step); pop(); append(" $text")
            })
        }
    }
}

@Composable
private fun WorkspaceRow(api: Api, ws: Workspace, agents: Map<String, Agent>, unread: Int, live: Boolean, open: () -> Unit) {
    val opened = api.deviceLong("opened:${ws.id}")
    val foot: @Composable () -> Unit = {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            if (opened > 0L) Meta("opened ${ago(opened)}")
            if (live) Tag("Live", Tone.Good)
            if (unread > 0) Tag("$unread unread", Tone.Info)
            Row(horizontalArrangement = Arrangement.spacedBy((-8).dp)) {
                ws.agents.take(4).mapNotNull(agents::get).forEach { agent ->
                    Box(Modifier.background(Web.surface, CircleShape).padding(2.dp)) { ChatAvatar(api, agent.id, agent.name, "agent", agent.avatar, 26.dp) }
                }
            }
            Text("→", color = Web.muted)
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().border(Web.stroke, Web.border, Web.panel).clickable(role = Role.Button, onClick = open)
        .padding(horizontal = 16.dp, vertical = 12.dp)) {
        val wide = maxWidth >= 600.dp
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                WorkspaceLogoTile(api, ws)
                Column(Modifier.weight(1f)) {
                    Text(ws.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    val lead = ws.lead?.let(agents::get)?.name?.let { " · led by $it" }.orEmpty()
                    Meta("${ws.agents.size} " + (if (ws.agents.size == 1) "agent" else "agents") + lead + " · " +
                        if (ws.host == "local") "this computer" else ws.host)
                    Text(ws.caseName, color = Web.muted, style = MaterialTheme.typography.labelMedium, fontFamily = Web.mono,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (wide) foot()
            }
            if (!wide) foot()
        }
    }
}
