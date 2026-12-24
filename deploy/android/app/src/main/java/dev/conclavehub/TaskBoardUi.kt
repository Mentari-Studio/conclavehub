package dev.conclavehub

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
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
import java.util.Calendar

/** The board's sorting and grouping, same rules as the web's `task-board-logic.js`. */
internal enum class TaskLane(val label: String, val hint: String, val states: Set<String>) {
    Needs("Needs you", "Check the result or try again", setOf("failed", "review")),
    Working("Working", "An agent is on it", setOf("running")),
    Next("Up next", "Starts by itself", setOf("blocked", "queued")),
    Done("Done", "Finished", setOf("done", "cancelled")),
}

internal fun taskLane(state: String): TaskLane? = TaskLane.entries.find { state in it.states }

private val TASK_STATE = mapOf("blocked" to "Up next", "queued" to "Up next", "running" to "Working", "review" to "Check the result",
    "failed" to "Failed", "done" to "Done", "cancelled" to "Cancelled")
private const val DAY = 86_400_000L

/** Why a task stands still, in plain words: the server's own notes name tasks by id. */
internal fun plainReason(t: JSONObject, byId: Map<String, JSONObject>, full: Boolean = false): String {
    val state = t.optString("state")
    if (state == "blocked") {
        val before = t.optJSONArray("dependsOn").strings().mapNotNull(byId::get).filter { it.optString("state") != "done" }
        return if (before.isEmpty()) "Waits for another task" else "Starts after: " + before.joinToString(", ") { it.optString("title") }
    }
    val reason = t.str("reason").orEmpty().trim()
    return when {
        state == "review" && reason.startsWith("waiting for lead") -> "Finished. Look at the result, then accept it."
        Regex("^upstream task \\S+ (failed|cancelled)$").matches(reason) -> "Not started: a task before it did not finish."
        reason == "timeout" -> "Ran out of time."
        reason.startsWith("every CLI in the chain was tried") ->
            ("No AI model could take it. " + if (full) reason.substringAfter("last: ", "") else "").trim()
        else -> reason.removePrefix("could not start worker: ").let { if (it == reason) it else "Could not start: $it" }
    }
}

internal fun midnight(at: Long): Long = Calendar.getInstance().apply {
    timeInMillis = at
    set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
}.timeInMillis

/** Midnights of the whole weeks, Monday first, that hold this moment's month. */
internal fun monthDays(at: Long): List<Long> {
    val first = Calendar.getInstance().apply { timeInMillis = midnight(at); set(Calendar.DAY_OF_MONTH, 1) }
    val lead = (first.get(Calendar.DAY_OF_WEEK) + 5) % 7
    val weeks = (lead + first.getActualMaximum(Calendar.DAY_OF_MONTH) + 6) / 7
    return List(weeks * 7) { i -> (first.clone() as Calendar).apply { add(Calendar.DAY_OF_MONTH, i - lead) }.timeInMillis }
}

internal class TaskPlan(val tasks: List<JSONObject>, val layers: List<List<JSONObject>>) {
    val id = tasks.first().id()
    val title: String = tasks.first().optString("title")
    val at = tasks.maxOf { it.optLong("updatedAt") }
    val done = tasks.count { it.optString("state") == "done" }
}

/** Tasks linked by `dependsOn`, as plans, latest first. Layer n waits for tasks up to layer n-1. */
internal fun planGroups(tasks: List<JSONObject>): List<TaskPlan> {
    val byId = tasks.associateBy { it.id() }
    val before = tasks.associate { t -> t.id() to t.optJSONArray("dependsOn").strings().filter { it in byId && it != t.id() } }
    val near = tasks.associate { it.id() to mutableSetOf<String>() }
    before.forEach { (id, list) -> list.forEach { near.getValue(id).add(it); near.getValue(it).add(id) } }
    val seen = mutableSetOf<String>()
    return tasks.mapNotNull { t ->
        if (!seen.add(t.id())) return@mapNotNull null
        val ids = mutableListOf(t.id())
        var i = 0
        while (i < ids.size) near.getValue(ids[i++]).forEach { if (seen.add(it)) ids.add(it) }
        if (ids.size == 1) return@mapNotNull null
        val depth = mutableMapOf<String, Int>()
        fun depthOf(id: String, path: Set<String>): Int = depth[id] ?: if (id in path) 0 // a circle in bad data
            else ((before.getValue(id).maxOfOrNull { depthOf(it, path + id) } ?: -1) + 1).also { depth[id] = it }
        val mine = ids.map(byId::getValue).sortedBy { it.optLong("createdAt") }
        TaskPlan(mine, mine.groupBy { depthOf(it.id(), emptySet()) }.toSortedMap().values.toList())
    }.sortedByDescending { it.at }
}

internal fun dayLabel(day: Long, now: Long = System.currentTimeMillis()): String =
    when (Math.round((midnight(now) - day) / DAY.toDouble())) { // rounded: a day is 23 or 25 hours when the clocks change
        0L -> "Today"
        1L -> "Yesterday"
        else -> java.text.SimpleDateFormat("EEEE, d MMMM", java.util.Locale.getDefault()).format(java.util.Date(day))
    }

@Composable
private fun laneColor(lane: TaskLane) = when (lane) {
    TaskLane.Needs -> Web.error; TaskLane.Working -> Web.working; TaskLane.Next -> Web.brand; TaskLane.Done -> Web.ok
}

private fun stateTone(state: String) = when (state) {
    "failed" -> Tone.Bad; "review" -> Tone.Warn; "running" -> Tone.Info; "done" -> Tone.Good; else -> Tone.Plain
}

private class Board(val tasks: List<JSONObject>, val agents: List<Agent>, val workspaces: List<Workspace>, val open: (String) -> Unit) {
    val byId = tasks.associateBy { it.id() }
    fun workspace(t: JSONObject) = workspaces.find { it.caseName == t.optString("caseName") }
}

@Composable
internal fun TaskBoard(api: Api, nav: Nav, live: Live, workspaces: List<Workspace>) {
    val tasks = taskData(api, nav, live)
    val directory = workData(nav, api) { Parse.agents(api.get("api/agents")) }
    var view by remember { mutableStateOf("Board") }
    var filter by remember { mutableStateOf("") }
    var openId by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf<List<String>?>(null) }
    val agents = directory.value.orEmpty()
    val all = tasks.value.orEmpty()
    val board = Board(all, agents, workspaces) { openId = it }
    val list = all.filter { filter.isEmpty() || filter == it.optString("caseName") }
    WorkPage {
        WorkPageHeading("Task board") {
            Actions {
                Segments(listOf("Board", "Calendar", "Plans"), view) { view = it }
                if (workspaces.size > 1) Choice("", filter, listOf("" to "All workspaces") + workspaces.map { it.caseName to it.name }) { filter = it }
                WorkButton("New task", true, agents.isNotEmpty()) { creating = emptyList() }
            }
        }
        WorkResult(tasks) {
            if (list.isEmpty()) EmptyBox("No tasks yet", "Tasks given to agents in your workspaces appear here.")
            else when (view) {
                "Calendar" -> CalendarView(api, board, list)
                "Plans" -> PlansView(api, board, list)
                else -> BoardView(api, board, list)
            }
        }
    }
    openId?.let(board.byId::get)?.let { t ->
        key(t.id()) {
            TaskSheet(api, nav, board, t, tasks::reload, { openId = null; creating = listOf(t.id()) }) { openId = null }
        }
    }
    creating?.let { after ->
        NewTask(api, nav, board, after, after.firstNotNullOfOrNull { board.byId[it]?.optString("caseName") }
            ?: filter.ifEmpty { workspaces.firstOrNull()?.caseName.orEmpty() }, tasks::reload) { creating = null }
    }
}

/** A title, why it stands still if it does, and who has it: everything else is a tap away. */
@Composable
private fun TaskCard(api: Api, board: Board, t: JSONObject, chip: Boolean = false, time: String? = null) {
    val state = t.optString("state")
    val lane = taskLane(state) ?: return
    val to = board.agents.find { it.id == t.optString("to") }
    val bar = laneColor(lane)
    Column(Modifier.fillMaxWidth().background(Web.surface, Web.panel).border(Web.stroke, Web.border, Web.panel)
        .clickable(role = Role.Button) { board.open(t.id()) }.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (chip || lane == TaskLane.Needs) Tag(TASK_STATE[state].orEmpty(), stateTone(state))
        else Box(Modifier.size(28.dp, 3.dp).background(bar, CircleShape))
        Text(t.optString("title"), fontWeight = FontWeight.SemiBold, maxLines = 3, overflow = TextOverflow.Ellipsis)
        val why = if (lane == TaskLane.Done) "" else plainReason(t, board.byId)
        if (why.isNotEmpty()) Text(why, color = Web.muted, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            if (to != null) ChatAvatar(api, to.id, to.name, "agent", to.avatar, 22.dp)
            Text(agentName(board.agents, t.optString("to")), Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(time ?: ago(t.optLong("updatedAt")), color = Web.muted, style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun LaneHead(lane: TaskLane, count: Int) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).background(laneColor(lane), CircleShape))
        Text(lane.label, style = webHead(14, 20))
        Meta(count.toString())
    }
    Meta(lane.hint)
}

@Composable
private fun LaneCards(api: Api, board: Board, lane: TaskLane, items: List<JSONObject>) {
    var older by remember { mutableStateOf(false) }
    val old = if (lane != TaskLane.Done || older) emptyList() else items.filter { System.currentTimeMillis() - it.optLong("updatedAt") >= 7 * DAY }
    if (items.isEmpty()) Meta("Nothing here")
    // shortcut: a lane draws at most 60 cards, move to a lazy list when boards grow past that
    (items - old.toSet()).take(60).forEach { t -> key(t.id()) { TaskCard(api, board, t) } }
    if (old.isNotEmpty()) WorkButton("Show ${old.size} older than a week") { older = true }
}

@Composable
private fun BoardView(api: Api, board: Board, list: List<JSONObject>) {
    val lanes = TaskLane.entries.associateWith { lane ->
        list.filter { it.optString("state") in lane.states }.sortedByDescending { it.optLong("updatedAt") }
    }
    var picked by remember { mutableStateOf<TaskLane?>(null) }
    BoxWithConstraints {
        if (maxWidth >= 720.dp) Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            lanes.forEach { (lane, items) ->
                Column(Modifier.weight(1f).background(Web.surface2, Web.panel).padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    LaneHead(lane, items.size)
                    LaneCards(api, board, lane, items)
                }
            }
        } else {
            val lane = picked ?: lanes.entries.firstOrNull { it.value.isNotEmpty() }?.key ?: TaskLane.Needs
            val names = lanes.map { (l, items) -> "${l.label} ${items.size}" }
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Segments(names, names[lane.ordinal]) { picked = TaskLane.entries[names.indexOf(it)] }
                Meta(lane.hint)
                key(lane) { LaneCards(api, board, lane, lanes.getValue(lane)) }
            }
        }
    }
}

@Composable
private fun CalendarView(api: Api, board: Board, list: List<JSONObject>) {
    val byDay = remember(list) { list.sortedByDescending { it.optLong("updatedAt") }.groupBy { midnight(it.optLong("updatedAt")) } }
    var day by remember { mutableLongStateOf(byDay.keys.first()) }
    var month by remember { mutableLongStateOf(day) }
    val shown = Calendar.getInstance().apply { timeInMillis = month }
    fun move(by: Int) { month = (shown.clone() as Calendar).apply { set(Calendar.DAY_OF_MONTH, 1); add(Calendar.MONTH, by) }.timeInMillis }
    val today = midnight(System.currentTimeMillis())
    val grid: @Composable () -> Unit = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(java.text.SimpleDateFormat("LLLL yyyy", java.util.Locale.getDefault()).format(java.util.Date(month)), Modifier.weight(1f),
                style = MaterialTheme.typography.titleLarge)
            GlyphButton("‹", "Month before") { move(-1) }
            GlyphButton("›", "Month after") { move(1) }
        }
        Actions { TaskLane.entries.forEach { lane ->
            Row(Modifier.padding(end = 6.dp), horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(8.dp).background(laneColor(lane), CircleShape)); Meta(lane.label)
            }
        } }
        val weekday = java.text.SimpleDateFormat("EEE", java.util.Locale.getDefault())
        monthDays(month).chunked(7).forEachIndexed { row, days ->
            if (row == 0) Row { days.forEach { Box(Modifier.weight(1f), contentAlignment = Alignment.Center) { Meta(weekday.format(java.util.Date(it))) } } }
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                days.forEach { d ->
                    val tasks = byDay[d].orEmpty()
                    val date = Calendar.getInstance().apply { timeInMillis = d }
                    val inMonth = date.get(Calendar.MONTH) == shown.get(Calendar.MONTH)
                    Column(Modifier.weight(1f).height(54.dp).background(if (d == day) Web.accentSoft else Web.surface, Web.row)
                        .border(Web.stroke, if (d == today || d == day) Web.accent else Web.border, Web.row)
                        .semantics(mergeDescendants = true) { contentDescription = "${dayLabel(d)}, ${tasks.size} tasks" }
                        .clickable(enabled = tasks.isNotEmpty(), role = Role.Button) { day = d }.padding(5.dp),
                        verticalArrangement = Arrangement.SpaceBetween) {
                        Text(date.get(Calendar.DAY_OF_MONTH).toString(), color = if (inMonth) Web.text else Web.borderStrong, style = webText(12, line = 16))
                        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                            TaskLane.entries.filter { lane -> tasks.any { it.optString("state") in lane.states } }
                                .forEach { Box(Modifier.size(8.dp).background(laneColor(it), CircleShape)) }
                        }
                    }
                }
            }
        }
    }
    val items: @Composable () -> Unit = {
        Text("${dayLabel(day)} · ${byDay[day].orEmpty().size}", style = MaterialTheme.typography.titleLarge)
        val clock = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT)
        Paged(byDay[day].orEmpty(), day) { TaskCard(api, board, it, chip = true, time = clock.format(java.util.Date(it.optLong("updatedAt")))) }
    }
    BoxWithConstraints {
        if (maxWidth >= 720.dp) Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            WorkBox(Modifier.weight(3f)) { grid() }
            WorkBox(Modifier.weight(2f)) { items() }
        } else Column(verticalArrangement = Arrangement.spacedBy(12.dp)) { WorkBox { grid() }; WorkBox { items() } }
    }
}

@Composable
private fun Progress(plan: TaskPlan) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(80.dp).height(6.dp).background(Web.surface3, CircleShape)) {
            Box(Modifier.fillMaxWidth(plan.done / plan.tasks.size.toFloat()).fillMaxHeight().background(Web.ok, CircleShape))
        }
        Meta("${plan.done} of ${plan.tasks.size} done")
    }
}

@Composable
private fun PlansView(api: Api, board: Board, list: List<JSONObject>) {
    val plans = remember(list) { planGroups(list) }
    if (plans.isEmpty()) return EmptyBox("No plans yet", "When one task must wait for another, they show up here together as numbered steps.")
    var at by remember { mutableStateOf<String?>(null) }
    BoxWithConstraints {
        val wide = maxWidth >= 720.dp
        val plan = plans.find { it.id == at } ?: if (wide) plans.first() else null
        val names: @Composable () -> Unit = {
            Paged(plans) { p ->
                Column(Modifier.fillMaxWidth().background(if (p === plan) Web.accentSoft else Web.surface, Web.panel)
                    .border(Web.stroke, if (p === plan) Web.accent else Web.border, Web.panel)
                    .selectable(p === plan, role = Role.Tab) { at = p.id }.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(p.title, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Progress(p)
                    Meta(listOfNotNull(board.workspace(p.tasks.first())?.name, ago(p.at)).joinToString(" · "))
                }
            }
        }
        val steps: @Composable () -> Unit = {
            if (plan != null) {
                Text(plan.title, style = MaterialTheme.typography.titleLarge)
                Progress(plan)
                plan.layers.forEachIndexed { i, tasks ->
                    val done = tasks.all { it.optString("state") == "done" }
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Box(Modifier.size(26.dp).background(if (done) Web.ok else Web.surface3, CircleShape), contentAlignment = Alignment.Center) {
                            Text((i + 1).toString(), color = if (done) Color.White else Web.text2, style = webText(12, FontWeight.Bold, 16))
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Strong("Step ${i + 1}" + if (tasks.size > 1) " · ${tasks.size} tasks at the same time" else "")
                            tasks.forEach { TaskCard(api, board, it, chip = true) }
                        }
                    }
                }
            }
        }
        if (wide) Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.weight(2f), verticalArrangement = Arrangement.spacedBy(8.dp)) { names() }
            WorkBox(Modifier.weight(3f)) { steps() }
        } else if (plan == null) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { names() }
        else Column { QuietButton({ at = null }) { Text("‹ All plans") }; WorkBox { steps() } }
    }
}

/** A pop-up as wide as the web's sheet, with a title and a close button. */
@Composable
internal fun WorkSheet(title: String, close: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    androidx.compose.ui.window.Dialog(close, androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.padding(16.dp).widthIn(max = 560.dp).fillMaxWidth().imePadding().background(Web.surface, Web.panel).border(Web.stroke, Web.border, Web.panel)) {
            Row(Modifier.padding(start = 20.dp, end = 10.dp, top = 12.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                ShellIcon("Close", CLOSE_ICON, Web.muted, close)
            }
            HorizontalDivider(color = Web.border)
            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
        }
    }
}

@Composable
private fun TaskSheet(api: Api, nav: Nav, board: Board, t: JSONObject, reload: () -> Unit, followUp: () -> Unit, close: () -> Unit) {
    val state = t.optString("state")
    val ws = board.workspace(t)
    var reason by remember { mutableStateOf<String?>(null) }
    val part: @Composable (String, String) -> Unit = { title, text -> Column { Strong(title); Text(text) } }
    WorkSheet(t.optString("title"), close) {
        Actions {
            Tag(TASK_STATE[state] ?: state, stateTone(state))
            Meta(listOfNotNull(agentName(board.agents, t.optString("from")) + " → " + agentName(board.agents, t.optString("to")),
                ws?.name, t.str("cli"), ago(t.optLong("updatedAt"))).joinToString(" · "))
        }
        val result = t.optJSONObject("result")
        val summary = result?.str("summary")
        if (summary != null) part("Result", summary)
        else plainReason(t, board.byId, full = true).takeIf { it.isNotEmpty() }?.let { part("Why", it) }
        t.str("brief")?.let { part("What was asked", it) }
        val waits = t.optJSONArray("dependsOn").strings().mapNotNull(board.byId::get)
        if (waits.isNotEmpty()) Column {
            Strong("Starts after")
            waits.forEach { d -> QuietButton({ board.open(d.id()) }) { Text("${d.optString("title")} · ${TASK_STATE[d.optString("state")]}") } }
        }
        val evidence = result?.optJSONArray("evidence").strings()
        if (evidence.isNotEmpty()) Excerpt("Proof (${evidence.size})", evidence.joinToString("\n"))
        WithWorkActions(nav) { action, run ->
            fun act(verb: String, done: String, body: JSONObject = JSONObject()) = run {
                api.post("api/tasks/${enc(t.id())}/$verb", body)
                action.status = done
                reason = null
                reload()
            }
            val text = reason
            if (text != null) {
                WorkField("What should change?", text, 3) { reason = it }
                Actions {
                    WorkButton("Send back", true, !action.busy) { act("reject", "Task returned for revision.", json("reason" to text.trim().ifEmpty { "Needs revision" })) }
                    WorkButton("Cancel") { reason = null }
                }
            } else Actions {
                if (state == "review") {
                    WorkButton("Accept", true, !action.busy) { act("accept", "Task accepted.") }
                    WorkButton("Reject", enabled = !action.busy) { reason = "" }
                }
                if (state == "failed" || state == "cancelled") WorkButton("Retry", true, !action.busy) { act("retry", "Task queued again.") }
                val origin = t.optJSONObject("origin")
                val from = origin?.str("workspace")?.let { id -> board.workspaces.find { it.id == id } }
                val channel = origin?.str("channel")
                val thread = origin?.str("thread")
                if (from != null && channel != null && thread != null) WorkButton("Open thread") { nav.push(Screen.Space(from, channel, thread = thread)) }
                else if (ws != null) WorkButton("Open thread", enabled = !action.busy) { run { nav.push(Screen.Space(ws, "tasks", thread = api.taskThread(ws, t.id()))) } }
                if (state in setOf("blocked", "queued", "running")) WorkButton("Cancel task", enabled = !action.busy) { act("cancel", "Task cancelled.") }
                if (state in setOf("blocked", "queued", "running", "review")) WorkButton("Follow-up", click = followUp)
            }
        }
    }
}

@Composable
private fun NewTask(api: Api, nav: Nav, board: Board, after: List<String>, startCase: String, reload: () -> Unit, close: () -> Unit) {
    var to by remember { mutableStateOf(board.agents.firstOrNull()?.id.orEmpty()) }
    var title by remember { mutableStateOf("") }
    var brief by remember { mutableStateOf("") }
    var case by remember { mutableStateOf(startCase) }
    var worktree by remember { mutableStateOf(true) }
    var minutes by remember { mutableStateOf("") }
    var deps by remember { mutableStateOf(after) }
    var more by remember { mutableStateOf(after.isNotEmpty()) }
    WorkSheet("New task", close) {
        WorkField("Title", title, hint = "For example: Add a dark theme") { title = it }
        WorkField("What should be done?", brief, 4, "What you want, and how you will know it is right.") { brief = it }
        Actions {
            Choice("Who does it", to, board.agents.map { it.id to it.name }) { to = it }
            if (board.workspaces.isNotEmpty()) Choice("Workspace", case, board.workspaces.map { it.caseName to it.name }) { case = it }
        }
        QuietButton({ more = !more }) { Text(if (more) "Fewer options" else "More options") }
        if (more) {
            CheckLabel("Work in a separate copy of the project (Git worktree)", worktree) { worktree = it }
            WorkField("Stop after (minutes)", minutes, hint = "Team default") { minutes = it.filter(Char::isDigit).take(4) }
            val open = board.tasks.filter { it.optString("state") in setOf("blocked", "queued", "running", "review") }
            if (open.isNotEmpty()) Strong("Start only after these are done")
            open.forEach { t -> CheckLabel(t.optString("title"), t.id() in deps) { on -> deps = if (on) deps + t.id() else deps - t.id() } }
        }
        WithWorkActions(nav) { state, run ->
            WorkButton(if (state.busy) "Creating task…" else "Create task", true, !state.busy && to.isNotEmpty() && title.isNotBlank() && brief.isNotBlank()) {
                run {
                    val body = json("to" to to, "title" to title.trim(), "brief" to brief.trim())
                    if (case.isNotEmpty()) { body.put("caseName", case); if (worktree) body.put("worktree", true) }
                    if (deps.isNotEmpty()) body.put("dependsOn", org.json.JSONArray(deps))
                    minutes.toIntOrNull()?.takeIf { it >= 1 }?.let { body.put("deadlineMinutes", it) }
                    api.post("api/tasks", body)
                    reload()
                    close()
                }
            }
        }
    }
}
