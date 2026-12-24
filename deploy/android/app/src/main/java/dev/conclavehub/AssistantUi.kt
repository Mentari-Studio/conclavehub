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
import org.json.JSONObject

private val QUICK_PROMPTS = listOf(
    "Today's brief" to "Give me today's brief across all workspaces: deadlines, blockers, and what needs my answer.",
    "What's blocked?" to "What tasks or agents are currently blocked or waiting for me?",
    "Weekly review" to "Summarize what got done this week, what slipped, and top 3 priorities next.",
    "Set a reminder" to "Remind me tomorrow at 09:00 to ",
)

private fun JSONObject.isAssistant() = optJSONObject("permissions")?.optBoolean("assistant") == true

@Composable
internal fun AssistantPage(api: Api, nav: Nav, live: Live, workspaces: List<Workspace>) {
    val agents = workData(nav, api) { api.get("api/agents").rows() }
    var picked by remember { mutableStateOf("") }
    WorkPage {
        WorkResult(agents) { list ->
            val assistants = list.filter { it.isAssistant() }
            val pa = assistants.find { it.id() == picked } ?: assistants.firstOrNull()
            var stopping by remember { mutableStateOf(false) }
            WithWorkActions(nav) { state, run ->
                WorkPageHeading("Personal Assistant", "Your PA's desk: briefs across workspaces, reminders and direct help.",
                    if (pa == null) null else ({
                        Actions {
                            if (assistants.size > 1) Choice("", pa.id(), assistants.map { it.id() to it.optString("name") }) { picked = it }
                            WorkButton("PA settings") { nav.push(Screen.AgentDetail(pa.id())) }
                            WorkButton("Stop as assistant", enabled = !state.busy) { stopping = true }
                        }
                    }))
                if (stopping && pa != null) ConfirmWork("${pa.optString("name")} will no longer read other workspaces or set reminders. Its chats stay.",
                    "Stop as assistant", { stopping = false }) {
                    run { api.patch("api/agents/${enc(pa.id())}", json("permissions" to json("assistant" to false))); agents.reload() }
                }
            }
            if (pa == null) AssistantSetup(api, nav, list, agents::reload)
            else key(pa.id()) { AssistantDesk(api, nav, live, workspaces, pa) }
        }
    }
}

@Composable
private fun AssistantSetup(api: Api, nav: Nav, agents: List<JSONObject>, done: () -> Unit) {
    val endpoints = workData(nav, api) { api.get("api/model-endpoints").rows().associateBy { it.id() } }
    var pick by remember { mutableStateOf("") }
    WorkBox {
        Section("Set up your Personal Assistant")
        Meta("A Personal Assistant reads your non-sensitive workspaces, prepares daily briefs, tracks open questions, and sets reminders.")
        WorkResult(endpoints) { known ->
            val eligible = agents.filter { !isFreeTierAgentJson(it, known) }
            if (eligible.isEmpty()) {
                Meta("Create an agent that does not use a free model first, on the Agents page.")
                WorkButton("Open Agents", true) { nav.push(Screen.Global(Destination.Agents)) }
            } else WithWorkActions(nav) { state, run ->
                val id = pick.ifEmpty { eligible.first().id() }
                Choice("Choose an existing agent", id, eligible.map {
                    it.id() to it.optString("name") + (it.str("role")?.let { role -> " · " + role.substringBefore(':').trim() }).orEmpty()
                }) { pick = it }
                WorkButton(if (state.busy) "Setting up…" else "Make Personal Assistant", true, !state.busy) {
                    run { api.patch("api/agents/${enc(id)}", json("permissions" to json("assistant" to true))); done() }
                }
            }
        }
    }
}

@Composable
private fun AssistantDesk(api: Api, nav: Nav, live: Live, workspaces: List<Workspace>, pa: JSONObject) {
    val id = pa.id()
    val name = pa.optString("name")
    val approvals = workData(nav, api, poll = 10_000L) {
        JSONObject(api.get("api/approvals")).rows("approvals").filter { it.optString("kind") != "idle" }
    }
    val reminders = workData(nav, api, live.generation) { api.get("api/me/reminders").rows() }
    val mine = workspaces.filter { id in it.agents }
    var wsId by remember { mutableStateOf("") }
    val ws = mine.find { it.id == wsId } ?: mine.firstOrNull()
    var typing by remember { mutableStateOf(false) }
    val waiting = approvals.value.orEmpty().size

    val desk: @Composable () -> Unit = {
        Box(Modifier.fillMaxWidth().background(Web.chrome, Web.panel)) {
            OfficeImage(api, pa.str("background") ?: defaultOffice(id), Modifier.matchParentSize())
            Box(Modifier.matchParentSize().background(Color(0xB30E2A30)))
            Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                ChatAvatar(api, id, name, "agent", pa.optString("avatar"), 88.dp)
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(name, color = Color.White, style = MaterialTheme.typography.headlineSmall)
                    Text(when {
                        waiting > 0 -> "$waiting item${if (waiting == 1) "" else "s"} waiting for your approval"
                        typing -> "Checking workspaces and preparing a reply…"
                        else -> "At desk · Ready for your brief"
                    }, color = Color.White)
                    val readable = workspaces.count { !it.sensitive }
                    val hidden = workspaces.size - readable
                    Meta("Reads $readable workspace${if (readable == 1) "" else "s"}" + if (hidden > 0) " · $hidden sensitive hidden" else "", Color.White.copy(alpha = .8f))
                }
            }
        }
        if (ws == null) EmptyBox("$name is not in a workspace yet", "Add $name to any workspace so you can chat here and receive daily briefs.") {
            WorkButton("Open Workspaces", true) { nav.push(Screen.Home) }
        } else key(ws.id) {
            DeskChat(api, nav, live, ws, id, name, typing, { typing = it }) {
                if (mine.size > 1) Choice("", ws.id, mine.map { it.id to it.name }) { wsId = it }
            }
        }
    }
    val side: @Composable () -> Unit = {
        WorkBox {
            Section("Needs your approval" + if (waiting > 0) " · $waiting" else "")
            if (waiting == 0) Meta("All caught up.")
            else {
                Meta("$waiting pending request${if (waiting == 1) "" else "s"} across your workspaces.")
                WorkButton("Review in Activity", true) { nav.push(Screen.Global(Destination.Activity)) }
            }
        }
        WorkBox {
            Section("Reminders" + reminders.value.orEmpty().size.let { if (it > 0) " · $it" else "" })
            WorkResult(reminders) { list ->
                if (list.isEmpty()) Meta("No active reminders. Ask $name to set one.")
                list.forEach { r -> key(r.optString("rid")) {
                    WithWorkActions(nav) { state, run ->
                        val due = r.optLong("due") <= System.currentTimeMillis()
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Strong(if (due) "⏰ Due now" else dateTime(r.optLong("due")))
                                Meta(r.optString("text").take(120))
                            }
                            WorkButton(if (due) "Done" else "Cancel", enabled = !state.busy) {
                                run { api.delete("api/me/reminders/${enc(r.optString("rid"))}"); reminders.reload() }
                            }
                        }
                    }
                } }
            }
        }
    }
    BoxWithConstraints {
        if (maxWidth >= 800.dp) Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) { desk() }
            Column(Modifier.width(300.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) { side() }
        } else Column(verticalArrangement = Arrangement.spacedBy(12.dp)) { desk(); side() }
    }
}

@Composable
private fun DeskChat(api: Api, nav: Nav, live: Live, ws: Workspace, agent: String, name: String, typing: Boolean,
                     setTyping: (Boolean) -> Unit, picker: @Composable () -> Unit) {
    val channel = "dm-$agent"
    val path = "api/workspaces/${enc(ws.id)}/channels/${enc(channel)}/messages"
    val messages = workData(nav, api, live.generation) { Parse.messages(api.get("$path?limit=30")) }
    LaunchedEffect(live) {
        live.events.collect { (event, data) ->
            if (data.optString("workspace") != ws.id) return@collect
            if (event == "chat:message" && data.optJSONObject("message")?.optString("channel") == channel) messages.reload()
            if (event == "chat:typing" && data.optString("channel") == channel) setTyping((data.optJSONArray("typers")?.length() ?: 0) > 0)
        }
    }
    var text by remember { mutableStateOf("") }
    WorkBox {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Section("Desk chat")
            Spacer(Modifier.weight(1f))
            picker()
            WorkButton("Open full DM") { nav.push(Screen.Space(ws, channel)) }
        }
        Actions { QUICK_PROMPTS.forEach { (label, prompt) -> QuietButton({ text = prompt }) { Text(label) } } }
        val scroll = rememberScrollState()
        val count = messages.value.orEmpty().size
        LaunchedEffect(count, typing) { scroll.animateScrollTo(scroll.maxValue) }
        Column(Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 360.dp).verticalScroll(scroll), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            WorkResult(messages) { list ->
                if (list.isEmpty()) Meta("Ask $name for today's brief, open questions, or a reminder.")
                list.filter { it.thread == null && !it.deleted }.forEach { m ->
                    val own = m.authorKind == "human"
                    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (own) Alignment.End else Alignment.Start) {
                        Meta(m.authorName)
                        Text(m.text, Modifier.widthIn(max = 520.dp).background(if (own) Web.accentSoft else Web.surface2, Web.panel).padding(horizontal = 12.dp, vertical = 8.dp))
                    }
                }
            }
            if (typing) Meta("$name is typing…")
        }
        WithWorkActions(nav) { state, run ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                WebField(text, { text = it }, Modifier.weight(1f), maxLines = 4, placeholder = { Text("Ask $name for a brief or reminder…") })
                WorkButton(if (state.busy) "Sending…" else "Send", true, text.isNotBlank() && !state.busy) {
                    run { api.post(path, json("text" to text.trim())); text = ""; messages.reload() }
                }
            }
        }
    }
}
