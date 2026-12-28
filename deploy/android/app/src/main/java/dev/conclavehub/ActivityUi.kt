package dev.conclavehub

import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import org.json.JSONObject

internal fun agentName(agents: List<Agent>, id: String) = if (id == "human") "you" else agents.find { it.id == id }?.name ?: id

@Composable
internal fun taskData(api: Api, nav: Nav, live: Live): WorkData<List<JSONObject>> {
    val tasks = workData(nav, api, live.generation) { api.get("api/tasks").rows() }
    LaunchedEffect(live, tasks) {
        live.events.collect { (event, _) -> if (event == "agent:task") tasks.reload() }
    }
    return tasks
}

internal suspend fun Api.taskThread(ws: Workspace, taskId: String): String? {
    val path = "api/workspaces/${enc(ws.id)}/channels/tasks/messages?limit=200"
    var before = ""
    do {
        val page = JSONObject(get(path + before))
        val messages = page.rows("messages")
        messages.firstOrNull { it.str("taskId") == taskId }?.let { return it.id() }
        if (!page.optBoolean("more") || messages.isEmpty()) return null
        before = "&before=" + messages.first().optLong("ts")
    } while (true)
}

private data class Update(val at: Long, val text: String, val detail: String?, val screen: Screen? = null)

private suspend fun Api.activityChat(workspaces: List<Workspace>): List<Update> = buildList {
    suspend fun <T> read(block: suspend () -> List<T>): List<T> = try {
        block()
    } catch (e: CancellationException) { throw e }
    catch (e: Unauthorized) { throw e }
    catch (_: Exception) { emptyList() }

    workspaces.forEach { ws ->
        val base = "api/workspaces/${enc(ws.id)}"
        read { get("$base/replies?limit=15").rows().map(Parse::message) }.forEach { m ->
            val channel = if (m.channel.startsWith("dm-")) "" else " #${m.channel}"
            add(Update(m.ts, "${m.authorName} replied in your thread in ${ws.name}$channel", m.text,
                Screen.Space(ws, m.channel, m.id, m.thread)))
        }
        read { Parse.channels(get("$base/channels")) }.filter { it.agentId != null }.forEach { dm ->
            read { Parse.messages(get("$base/channels/${enc(dm.id)}/messages?limit=5")) }.filter { it.authorKind != "human" }.forEach { m ->
                add(Update(m.ts, "${m.authorName} answered you in ${ws.name}", m.text, Screen.Space(ws, dm.id, m.id, m.thread)))
            }
        }
    }
}

@Composable
internal fun ActivityPage(api: Api, nav: Nav, live: Live, workspaces: List<Workspace>, admin: Boolean = true) {
    val approvals = if (admin) workData(nav, api, poll = 5000L) {
        JSONObject(api.get("api/approvals")).rows("approvals").filter { it.optString("kind") != "idle" }
    } else null
    LaunchedEffect(live, approvals) {
        if (approvals == null) return@LaunchedEffect
        live.events.collect { (event, _) ->
            if (event == "approval:pending" || event == "approval:resolved") approvals.reload()
        }
    }
    val decisions = if (admin) workData(nav, api, live.generation) {
        parseDecisionGates(api.get("api/decisions?status=pending"))
    } else null
    LaunchedEffect(live, decisions) {
        if (decisions == null) return@LaunchedEffect
        live.events.collect { (event, _) ->
            if (event == "decision:pending" || event == "decision:answered") decisions.reload()
        }
    }
    val reminders = workData(nav, api, live.generation) { api.get("api/me/reminders").rows() }
    val tasks = if (admin) taskData(api, nav, live) else null
    val directory = if (admin) workData(nav, api) { Parse.agents(api.get("api/agents")) } else null
    val learned = if (admin) workData(nav, api, live.generation) { api.get("api/agents/learned?limit=30").rows() } else null
    val chat = workData(nav, api, workspaces, live.generation) { api.activityChat(workspaces) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { delay(30_000); now = System.currentTimeMillis() } }
    val agents = directory?.value.orEmpty()
    WorkPage {
        WorkPageHeading("Activity", if (admin) "Everything that needs you, from every workspace. Approvals first." else "Reminders and replies from your workspaces.")
        if (decisions != null) {
            val dList = decisions.value.orEmpty()
            if (dList.isNotEmpty()) {
                Section("Decision gates · ${dList.size}")
                dList.forEach { g -> key(g.id) { DecisionGateCard(api, nav, g, decisions::reload) } }
            }
        }
        if (approvals != null) {
            val size = approvals.value.orEmpty().size
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Section("Needs your approval" + if (size > 0) " · $size" else "")
                if (size > 0) ActionDot()
            }
            WorkResult(approvals) { items ->
                if (items.isEmpty()) Meta("Nothing waits for your approval.")
                items.forEach { a -> key(a.id()) { Approval(api, nav, a, approvals::reload) } }
            }
        }
        WorkResult(reminders) { list ->
            if (list.isNotEmpty()) Section("Reminders")
            val ordered = list.filter { it.optLong("due") <= now }.sortedByDescending { it.optLong("due") } +
                list.filter { it.optLong("due") > now }.sortedBy { it.optLong("due") }
            ordered.forEach { r -> key(r.optString("rid")) {
                WithWorkActions(nav) { state, run ->
                    val due = r.optLong("due")
                    val ws = workspaces.find { it.id == r.optString("ws") }
                    val open = { if (ws != null) nav.push(Screen.Space(ws, r.optString("channel"), r.str("thread") ?: r.str("id"))) }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).clickable(enabled = ws != null, onClick = open).padding(6.dp)) {
                            Strong((if (due <= now) "⏰ Reminder" else "⏰ " + dateTime(due)) + ": " + r.optJSONObject("author")?.optString("name").orEmpty())
                            Meta(r.optString("text").take(160))
                        }
                        WorkButton(if (due <= now) "Done" else "Cancel", enabled = !state.busy) {
                            run { api.delete("api/me/reminders/${enc(r.optString("rid"))}"); reminders.reload() }
                        }
                    }
                }
            } }
        }
        Section("Mentions and updates")
        val updates = tasks?.value.orEmpty().map { t ->
            val verb = t.optString("state").let { if (it == "running") "is working on" else it }
            val from = t.str("from")?.let { " (from ${agentName(agents, it)})" }.orEmpty()
            Update(t.optLong("updatedAt"), "${agentName(agents, t.optString("to"))} $verb \"${t.optString("title")}\"$from",
                t.str("reason") ?: t.optJSONObject("result")?.str("summary"))
        } + learned?.value.orEmpty().map { e ->
            val verb = if (e.optString("status") == "draft") "wrote a skill that waits for your OK" else "learned"
            Update(e.optLong("at"), "${agentName(agents, e.optString("agentId"))} $verb: ${e.optString("name")} v${e.optInt("version")}", e.str("blocked"))
        } + chat.value.orEmpty()
        if (updates.isEmpty()) {
            if (chat.value != null) EmptyBox("Nothing yet", "Mentions, replies and task changes will appear here.")
        } else {
            var query by remember { mutableStateOf("") }
            WebField(query, { query = it }, Modifier.widthIn(max = 420.dp).fillMaxWidth(), singleLine = true, placeholder = { Text("Search activity") })
            val q = query.trim()
            val shown = updates.filter { q.isEmpty() || "${it.text} ${it.detail.orEmpty()}".contains(q, ignoreCase = true) }.sortedByDescending { it.at }
            if (shown.isEmpty()) Meta("Nothing matches.")
            Paged(shown, q, size = 10) { item ->
                Row(Modifier.fillMaxWidth().then(if (item.screen == null) Modifier else Modifier.clickable { nav.push(item.screen) })
                    .padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Column(Modifier.weight(1f)) {
                        Text(item.text, style = MaterialTheme.typography.labelLarge)
                        item.detail?.let { Meta(it.take(200)) }
                    }
                    Meta(ago(item.at))
                }
                HorizontalDivider(color = Web.border)
            }
        }
        chat.error?.let { ErrorBanner(it) }
    }
}

@Composable
private fun Approval(api: Api, nav: Nav, a: JSONObject, reload: () -> Unit) {
    val base = "api/approvals/${enc(a.id())}"
    WorkBox {
        Strong(a.optString("sessionName"))
        val kind = when (a.optString("kind")) { "permission" -> "Permission"; "question" -> "Question"; else -> "Waiting" }
        Meta(listOfNotNull(kind, ago(a.optLong("createdAt")), a.str("cwd")).joinToString(" · "))
        val summary = listOfNotNull(a.str("toolName"), a.str("toolSummary") ?: a.str("message")).joinToString(": ")
        if (summary.isNotEmpty()) PlainExcerpt(summary)
        a.str("context")?.let { Excerpt("What the terminal shows", it) }
        WithWorkActions(nav) { state, run ->
            var pending by remember { mutableStateOf("") }
            fun answer(body: JSONObject) {
                pending = "Sending answer…"
                run { api.post("$base/answer", body); reload() }
            }
            if (state.busy) Meta(pending)
            Actions {
                val options = a.rows("options")
                if (a.optBoolean("answerInTerminal")) Meta("Answer this one in its terminal.")
                else if (options.isNotEmpty()) options.forEach { o ->
                    WorkButton(o.optString("label"), o.optInt("n") == 1, !state.busy) {
                        answer(json("action" to "option", "option" to o.optInt("n")))
                    }
                } else {
                    WorkButton("Approve", true, !state.busy) { answer(json("action" to "approve")) }
                    WorkButton("Deny", enabled = !state.busy) { answer(json("action" to "deny")) }
                }
                WorkButton("Open its terminal", enabled = !state.busy) {
                    pending = "Opening terminal…"
                    run { api.openSession(a.optString("sessionId"), nav) }
                }
                WorkButton("Dismiss", enabled = !state.busy) {
                    pending = "Dismissing…"
                    run { api.post("$base/dismiss"); reload() }
                }
            }
        }
    }
}
