@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package dev.conclavehub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

private val OPEN_TASK_STATES = setOf("queued", "running")
private val LIVE_STATE_RANK = mapOf("needs" to 0, "failed" to 1, "working" to 2, "queued" to 3, "cancelled" to 4, "done" to 5)
private val LIVE_STATE_LABEL = mapOf(
    "needs" to "Needs you",
    "failed" to "Failed",
    "working" to "Working",
    "queued" to "Queued",
    "cancelled" to "Cancelled",
    "done" to "Done",
)
private val ROOM_THEMES = listOf("office" to "Office", "cafe" to "Café", "base" to "Base", "space" to "Space")
private val ROOM_REACTIONS = listOf("👍", "👏", "🎉", "❤️", "😂", "👀")

internal data class ThreadOrigin(val workspace: String, val channel: String, val thread: String) {
    val key: String get() = "$workspace:$channel:$thread"
    val liveRoomId: String get() = "live~$workspace~$channel~$thread"
}

internal data class ThreadAgentState(val id: String, val state: String, val doing: String)

internal data class ThreadLiveSummary(
    val key: String,
    val tasks: List<JSONObject>,
    val total: Int,
    val done: Int,
    val failed: Int,
    val open: Int,
    val live: Boolean,
    val needs: Boolean,
    val startedAt: Long,
    val endedAt: Long?,
    val agents: List<ThreadAgentState>,
)

internal data class ThreadRecapRow(val id: String, val agent: String, val state: String, val title: String, val text: String)

internal data class ThreadRecap(
    val rows: List<ThreadRecapRow>,
    val files: List<String>,
    val tests: TestResults?,
    val page: String?,
)

internal data class ThreadDiscussion(
    val topic: String,
    val participants: List<String>,
    val rounds: Int,
    val round: Int,
    val current: String?,
    val summarizer: String?,
    val phase: String,
    val endedReason: String?,
)

internal fun threadKey(workspace: String, channel: String, thread: String): String = "$workspace:$channel:$thread"

internal fun formatElapsedMin(ms: Long): String {
    val min = (ms.coerceAtLeast(0L) + 30_000L) / 60_000L
    return if (min < 60L) "$min min" else "${min / 60} h" + if (min % 60L != 0L) " ${min % 60} min" else ""
}

internal fun computeThreadSummaries(tasks: List<JSONObject>, waiting: Set<String>): Map<String, ThreadLiveSummary> {
    val byThread = linkedMapOf<String, MutableList<JSONObject>>()
    for (t in tasks) {
        val o = t.optJSONObject("origin") ?: continue
        val ws = o.str("workspace") ?: continue
        val ch = o.str("channel") ?: continue
        val th = o.str("thread") ?: continue
        byThread.getOrPut(threadKey(ws, ch, th)) { mutableListOf() }.add(t)
    }
    return byThread.mapValues { (key, list) ->
        val agents = linkedMapOf<String, ThreadAgentState>()
        fun put(id: String, state: String, doing: String) {
            val cur = agents[id]
            if (cur == null || (LIVE_STATE_RANK[state] ?: 9) < (LIVE_STATE_RANK[cur.state] ?: 9)) {
                agents[id] = ThreadAgentState(id, state, doing)
            }
        }
        for (t in list) {
            val st = t.optString("state")
            val workerSid = t.str("workerSessionId")
            val state = when (st) {
                "running" -> if (workerSid != null && workerSid in waiting) "needs" else "working"
                "queued" -> "queued"
                "failed" -> "failed"
                "cancelled" -> "cancelled"
                else -> "done"
            }
            put(t.optString("to"), state, t.optString("title"))
        }
        val open = list.count { it.optString("state") in OPEN_TASK_STATES }
        for (t in list) {
            val from = t.optString("from")
            if (from.isBlank() || from == "human" || from in agents) continue
            agents[from] = ThreadAgentState(from, if (open > 0) "working" else "done", if (open > 0) "Waiting on the team" else "")
        }
        val startedAt = list.minOf { it.optLong("createdAt") }
        val endedAt = if (open > 0) null else list.maxOf { it.optLong("endedAt", it.optLong("updatedAt")) }
        val orderedAgents = agents.values.sortedBy { LIVE_STATE_RANK[it.state] ?: 9 }
        ThreadLiveSummary(
            key = key,
            tasks = list,
            total = list.size,
            done = list.count { it.optString("state") == "done" },
            failed = list.count { it.optString("state") == "failed" },
            open = open,
            live = open > 0,
            needs = orderedAgents.any { it.state == "needs" },
            startedAt = startedAt,
            endedAt = endedAt,
            agents = orderedAgents,
        )
    }
}

internal fun computeThreadRecap(summary: ThreadLiveSummary): ThreadRecap {
    val ordered = summary.tasks.sortedBy { it.optLong("createdAt") }
    val rows = ordered.map { t ->
        val st = t.optString("state")
        val result = t.optJSONObject("result")
        val text = when (st) {
            "done" -> result?.str("summary").orEmpty()
            "failed" -> t.str("reason") ?: result?.str("summary").orEmpty()
            else -> "Stopped."
        }
        ThreadRecapRow(
            id = t.id(),
            agent = t.optString("to"),
            state = when (st) { "done" -> "done"; "failed" -> "failed"; else -> "cancelled" },
            title = t.optString("title"),
            text = text,
        )
    }
    val files = ordered.flatMap { it.optJSONObject("result")?.optJSONArray("files").strings() }.distinct()
    var passed = 0L
    var failed = 0L
    var skipped = 0L
    var hasTests = false
    val failures = mutableListOf<String>()
    for (t in ordered) {
        val evidence = t.optJSONObject("result")?.optJSONArray("evidence").strings()
        for (e in evidence) {
            val r = testResults(e) ?: continue
            hasTests = true
            passed += r.passed
            failed += r.failed
            skipped += r.skipped
            failures.addAll(r.failures)
        }
    }
    val tests = if (hasTests) TestResults("Tests", passed, failed, skipped, failures.distinct().take(12)) else null
    val indexHtml = Regex("""(^|/)index\.html?$""", RegexOption.IGNORE_CASE)
    val anyHtml = Regex("""\.html?$""", RegexOption.IGNORE_CASE)
    val page = files.firstOrNull { indexHtml.containsMatchIn(it) } ?: files.firstOrNull { anyHtml.containsMatchIn(it) }
    return ThreadRecap(rows, files, tests, page)
}

internal fun computeRoomSessions(tasks: List<JSONObject>, chat: Map<String, SessionInfo>): Map<String, SessionInfo> {
    val out = chat.filterValues { it.id.isNotEmpty() }.toMutableMap()
    for (t in tasks.sortedBy { it.optLong("createdAt") }) {
        val wid = t.str("workerSessionId")
        if (t.optString("state") == "running" && wid != null) {
            val to = t.optString("to")
            out[to] = SessionInfo(wid, to, t.optString("cli"), "busy", true, "")
        }
    }
    return out
}

internal fun computeCellStage(agent: String, data: JSONObject?, session: SessionInfo?, watching: Boolean): RoomStage? {
    val sid = session?.id?.takeIf { it.isNotEmpty() }
    if (watching && sid != null) return RoomStage("live", agent, sessionId = sid)
    if (data == null) return null
    val dataSid = data.str("sessionId")
    if (sid != null && dataSid != null && dataSid != sid) return null
    val active = data.optJSONObject("active")?.takeIf { it.optJSONObject("screen") != null }
    val call = active ?: data.optJSONArray("calls").objects { it }
        .lastOrNull { it.optJSONObject("screen")?.str("kind").let { k -> k != null && k != "tasks" } }
        ?: return null
    val kind = call.optJSONObject("screen")?.str("kind") ?: return null
    val viewKind = if (kind == "terminal" && testResults(call.optString("output")) != null) "tests" else kind
    return RoomStage(viewKind, agent, call, dataSid ?: sid)
}

internal fun parseThreadDiscussion(raw: String): ThreadDiscussion? {
    if (raw.isBlank() || raw == "null") return null
    return runCatching {
        val o = JSONObject(raw)
        ThreadDiscussion(
            topic = o.optString("topic"),
            participants = o.optJSONArray("participants").strings(),
            rounds = o.optInt("rounds", 1),
            round = o.optInt("round", 1),
            current = o.str("current"),
            summarizer = o.str("summarizer"),
            phase = o.optString("phase", "ended"),
            endedReason = o.str("endedReason"),
        )
    }.getOrNull()
}

@Composable
internal fun rememberThreadLive(api: Api, nav: Nav, live: Live, enabled: Boolean): Map<String, ThreadLiveSummary> {
    var tasks by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var waiting by remember { mutableStateOf<Set<String>>(emptySet()) }
    var tick by remember { mutableIntStateOf(0) }

    LaunchedEffect(api, live.generation, enabled) {
        if (!enabled) return@LaunchedEffect
        suspend fun loadTasks() {
            apiAttempt(nav, {}) { api.get("api/tasks").rows() }?.let { tasks = it }
        }
        suspend fun loadWaiting() {
            apiAttempt(nav, {}) {
                JSONObject(api.get("api/approvals")).rows("approvals")
                    .filter { it.optString("kind") != "idle" }.map { it.optString("sessionId") }.toSet()
            }?.let { waiting = it }
        }
        launch { loadTasks() }
        launch { loadWaiting() }
        launch {
            live.events.collect { (name, data) ->
                when (name) {
                    "agent:task" -> {
                        val task = data.optJSONObject("task")
                        if (task == null || task.id().isEmpty()) loadTasks()
                        else tasks = listOf(task) + tasks.filterNot { it.id() == task.id() }
                    }
                    "approval:pending", "approval:resolved" -> loadWaiting()
                }
            }
        }
        while (true) {
            delay(30_000)
            tick++
        }
    }
    return remember(tasks, waiting, tick) { computeThreadSummaries(tasks, waiting) }
}

private fun stateColor(state: String): Color = when (state) {
    "needs", "failed" -> Web.error
    "working" -> Web.working
    "done" -> Web.ok
    else -> Web.muted
}

@Composable
internal fun ThreadLiveCard(
    api: Api,
    nav: Nav,
    summary: ThreadLiveSummary,
    agents: List<Agent>,
    onAgent: (String) -> Unit,
    onWatch: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val uri = LocalUriHandler.current
    val agentMap = remember(agents) { agents.associateBy(Agent::id) }
    var asking by remember(summary.key) { mutableStateOf(false) }
    var busy by remember(summary.key) { mutableStateOf(false) }
    var error by remember(summary.key) { mutableStateOf<String?>(null) }

    val status = when {
        summary.needs -> "needs"
        summary.live -> "live"
        summary.failed > 0 -> "failed"
        else -> "done"
    }
    val head = when (status) {
        "needs" -> "Needs you"
        "live" -> "Live"
        "failed" -> "Finished with failures"
        else -> "Finished"
    }
    val badgeColor = when (status) {
        "needs", "failed" -> Web.error
        "live" -> Web.working
        else -> Web.ok
    }
    val borderColor = if (status == "needs" || status == "failed") Web.errorStroke else Web.border
    val elapsedText = formatElapsedMin((summary.endedAt ?: System.currentTimeMillis()) - summary.startedAt)

    Column(
        modifier.fillMaxWidth().padding(top = 6.dp)
            .background(Web.surface2, Web.panel)
            .border(Web.stroke, borderColor, Web.panel)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(if (summary.live) "●" else if (summary.failed > 0) "!" else "✓", color = badgeColor, style = webText(12, FontWeight.Bold))
            Column(Modifier.weight(1f)) {
                Text(head, style = webText(13, FontWeight.Bold), color = Web.text)
                val failedSuffix = if (summary.failed > 0) " · ${summary.failed} failed" else ""
                Text("$elapsedText · ${summary.done}/${summary.total} tasks done$failedSuffix",
                    color = Web.muted, style = MaterialTheme.typography.labelSmall)
            }
            if (onWatch != null && (summary.live || summary.needs)) {
                PrimaryButton(onWatch, Modifier.height(30.dp), contentPadding = PaddingValues(horizontal = 10.dp)) {
                    Text("Watch live", style = webText(12, FontWeight.SemiBold))
                }
            }
            if (summary.open > 0 && !asking) {
                OutlineButton({ asking = true }, Modifier.height(30.dp)) {
                    Text("Stop all", style = webText(12, FontWeight.SemiBold))
                }
            }
        }
        if (asking) {
            Column(Modifier.fillMaxWidth().background(Web.errorFill, Web.control).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val noun = if (summary.open == 1) "task" else "tasks"
                Text("Stop ${summary.open} open $noun in this thread? Agents stop where they are.", color = Web.errorInk, style = webText(13))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlineButton({ asking = false }, enabled = !busy) { Text("Keep working") }
                    PrimaryButton({
                        busy = true
                        error = null
                        scope.launch {
                            var failedStops = 0
                            summary.tasks.filter { it.optString("state") in OPEN_TASK_STATES }.forEach { t ->
                                val ok = apiAttempt(nav, {}) { api.post("api/tasks/${enc(t.id())}/cancel"); true }
                                if (ok != true) failedStops++
                            }
                            busy = false
                            asking = false
                            if (failedStops > 0) error = "$failedStops task${if (failedStops == 1) "" else "s"} could not be stopped."
                        }
                    }, enabled = !busy) { Text(if (busy) "Stopping…" else "Stop all") }
                }
            }
        }
        error?.let { Text(it, color = Web.errorInk, style = MaterialTheme.typography.bodySmall) }
        if (summary.live) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                summary.agents.forEach { a ->
                    val agent = agentMap[a.id]
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ChatAvatar(api, a.id, agent?.name ?: a.id, "agent", agent?.avatar.orEmpty(), 20.dp)
                        Text(agent?.name ?: a.id, Modifier.clickable { onAgent(a.id) },
                            color = Web.accent, style = webText(13, FontWeight.SemiBold))
                        Text(LIVE_STATE_LABEL[a.state] ?: a.state,
                            Modifier.background(stateColor(a.state).copy(alpha = .14f), Web.control).padding(horizontal = 6.dp, vertical = 1.dp),
                            color = stateColor(a.state), style = webText(11, FontWeight.SemiBold))
                        if (a.doing.isNotBlank()) Text(a.doing, Modifier.weight(1f), color = Web.muted,
                            style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        } else {
            val recap = remember(summary) { computeThreadRecap(summary) }
            val workspaceId = summary.tasks.firstOrNull()?.optJSONObject("origin")?.str("workspace")
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                recap.rows.forEach { r ->
                    val agent = agentMap[r.agent]
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
                        ChatAvatar(api, r.agent, agent?.name ?: r.agent, "agent", agent?.avatar.orEmpty(), 20.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(agent?.name ?: r.agent, Modifier.clickable { onAgent(r.agent) },
                                    color = Web.accent, style = webText(13, FontWeight.SemiBold))
                                Text(LIVE_STATE_LABEL[r.state] ?: r.state,
                                    Modifier.background(stateColor(r.state).copy(alpha = .14f), Web.control).padding(horizontal = 6.dp, vertical = 1.dp),
                                    color = stateColor(r.state), style = webText(11, FontWeight.SemiBold))
                                Text(r.title, Modifier.weight(1f), color = Web.muted, style = MaterialTheme.typography.bodySmall,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            if (r.text.isNotBlank()) Text(r.text, color = Web.text, style = MaterialTheme.typography.bodySmall,
                                maxLines = 3, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                if (recap.tests != null || recap.files.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        recap.tests?.let { tr ->
                            val label = listOfNotNull(
                                "Tests ${tr.passed} passed",
                                "${tr.failed} failed".takeIf { tr.failed > 0 },
                                "${tr.skipped} skipped".takeIf { tr.skipped > 0 },
                            ).joinToString(" · ")
                            val bad = tr.failed > 0
                            Text(label, Modifier.background(if (bad) Web.errorFill else Web.successFill, Web.control)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                                color = if (bad) Web.errorInk else Web.successInk, style = webText(11, FontWeight.SemiBold))
                        }
                        recap.files.take(8).forEach { f ->
                            Text(f.substringAfterLast('/'), Modifier.background(Web.surface, Web.control)
                                .border(Web.stroke, Web.border, Web.control).padding(horizontal = 6.dp, vertical = 2.dp),
                                fontFamily = Web.mono, style = webText(11), color = Web.text)
                        }
                        if (recap.files.size > 8) {
                            Text("+${recap.files.size - 8} more", color = Web.muted, style = webText(11))
                        }
                    }
                }
                if (recap.page != null && workspaceId != null) {
                    PrimaryButton({
                        scope.launch {
                            error = null
                            apiAttempt(nav, { error = it }) {
                                val res = JSONObject(api.post("api/workspaces/${enc(workspaceId)}/html-view", json("path" to recap.page)))
                                val rel = res.optString("url").trimStart('/')
                                if (rel.isNotEmpty()) openWebUrl(uri, "${api.baseUrl}/$rel")
                            }
                        }
                    }, Modifier.height(30.dp), contentPadding = PaddingValues(horizontal = 12.dp)) {
                        Text("Preview", style = webText(12, FontWeight.SemiBold))
                    }
                }
            }
        }
    }
}

@Composable
internal fun ThreadLiveRoom(
    api: Api,
    nav: Nav,
    live: Live,
    origin: ThreadOrigin,
    summary: ThreadLiveSummary,
    agents: List<Agent>,
    link: String,
    compact: Boolean,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val mid = origin.liveRoomId
    val agentMap = remember(agents) { agents.associateBy(Agent::id) }
    val participants = remember(summary.tasks) {
        summary.tasks.sortedBy { it.optLong("createdAt") }
            .flatMap { listOf(it.optString("from"), it.optString("to")) }
            .filter { it.isNotBlank() && it != "human" }.distinct()
    }
    val stateByAgent = remember(summary.agents) { summary.agents.associateBy(ThreadAgentState::id) }
    var chatSessions by remember(origin.key) { mutableStateOf<Map<String, SessionInfo>>(emptyMap()) }
    var feed by remember(origin.key) { mutableStateOf(RoomActivityFeed()) }
    var target by remember(origin.key) { mutableStateOf("") }
    var watching by remember(origin.key) { mutableStateOf<Set<String>>(emptySet()) }
    var look by remember { mutableStateOf(api.deviceText("liveRoomLook")?.takeIf { it in setOf("work", "fun") } ?: "work") }
    var roomTheme by remember { mutableStateOf(api.deviceText("liveRoomTheme")?.takeIf { t -> ROOM_THEMES.any { it.first == t } } ?: "office") }
    var stagePin by remember(origin.key) { mutableStateOf<RoomStage?>(null) }
    var burst by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(burst) { if (burst != null) { delay(2200); burst = null } }

    fun name(id: String) = if (id == "human") "You" else agentMap[id]?.name ?: id

    LaunchedEffect(mid, live.generation) {
        live.events.collect { (event, data) ->
            if (event == "agent:meetingActivity" && data.optString("mid") == mid) {
                feed = feed.merge(data)
            }
        }
    }
    LaunchedEffect(mid, live.generation) {
        if (live.generation == 0) return@LaunchedEffect
        try {
            while (true) {
                val previous = feed
                val result = apiAttempt(nav, {}) { api.roomActivity(mid, true) }
                if (result != null && result != "null" && previous === feed) {
                    feed = RoomActivityFeed().merge(JSONObject(result))
                }
                delay(15_000)
            }
        } finally {
            withContext(NonCancellable) { runCatching { api.roomActivity(mid, false) } }
        }
    }
    LaunchedEffect(origin.workspace, participants) {
        if (participants.isEmpty()) return@LaunchedEffect
        while (true) {
            chatSessions = coroutineScope {
                participants.map { id ->
                    async {
                        id to apiAttempt(nav, {}) {
                            val d = JSONObject(api.get("api/workspaces/${enc(origin.workspace)}/agents/${enc(id)}/session"))
                            SessionInfo(d.optString("sessionId"), name(id), "", "", d.optBoolean("working"), "")
                        }
                    }
                }.awaitAll().mapNotNull { (id, s) -> s?.let { id to it } }.toMap()
            }
            delay(4000)
        }
    }

    val sessions = remember(summary.tasks, chatSessions) { computeRoomSessions(summary.tasks, chatSessions) }
    val stage = roomStageView(participants, feed, sessions, stagePin)
    val activeTarget = target.takeIf { it in participants }
        ?: stage?.agent?.takeIf { it in participants }
        ?: summary.agents.firstOrNull { it.state == "working" }?.id?.takeIf { it in participants }
        ?: participants.firstOrNull().orEmpty()

    Column(
        modifier.fillMaxWidth().background(Web.surface2).border(Web.stroke, Web.border),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("● Live Room", color = Web.working, style = webText(13, FontWeight.Bold))
            if (!compact && look == "fun") {
                Text(if (stagePin != null) "Pinned" else "Following", color = Web.muted, style = MaterialTheme.typography.labelSmall)
                if (stagePin != null) QuietButton({ stagePin = null }) { Text("Follow") }
            }
            Spacer(Modifier.weight(1f))
            if (!compact) {
                if (look == "fun") {
                    Choice("", roomTheme, ROOM_THEMES) {
                        roomTheme = it
                        api.saveDeviceText("liveRoomTheme", it)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    listOf("work" to "Work", "fun" to "Fun").forEach { (id, label) ->
                        val active = look == id
                        WebButton({
                            look = id
                            api.saveDeviceText("liveRoomLook", id)
                        }, Modifier, true, if (active) Web.accentInk else Web.text,
                            if (active) Web.accent else Web.surface, Web.border, 28.dp, PaddingValues(horizontal = 10.dp)) {
                            Text(label, style = webText(12, FontWeight.SemiBold))
                        }
                    }
                }
            }
            QuietButton(onClose) { Text("Minimize") }
        }

        if (participants.isEmpty()) {
            Text(if (summary.live || summary.needs) "Waiting for agents…" else "Work finished. See the recap below.",
                Modifier.padding(horizontal = 12.dp), color = Web.muted, style = MaterialTheme.typography.bodySmall)
        } else if (compact) {
            val pagerState = rememberPagerState(pageCount = { participants.size })
            LaunchedEffect(pagerState.currentPage, participants) {
                participants.getOrNull(pagerState.currentPage)?.let { target = it }
            }
            HorizontalPager(pagerState, Modifier.fillMaxWidth().heightIn(min = 210.dp, max = 300.dp)) { page ->
                val agentId = participants[page]
                LiveAgentCell(api, nav, agentId, agentMap[agentId], stateByAgent[agentId], feed.agents[agentId],
                    sessions[agentId], agentId in watching, {
                        watching = if (agentId in watching) watching - agentId else watching + agentId
                    }, { target = agentId }, ::name, feed.tasks, Modifier.fillMaxSize().padding(horizontal = 12.dp))
            }
            if (participants.size > 1) {
                val scope = rememberCoroutineScope()
                Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), horizontalArrangement = Arrangement.Center) {
                    participants.forEachIndexed { i, id ->
                        val current = i == pagerState.currentPage
                        Box(Modifier.padding(horizontal = 4.dp).size(if (current) 10.dp else 8.dp)
                            .clip(CircleShape)
                            .background(if (current) Web.accent else Web.borderStrong)
                            .semantics { contentDescription = name(id) }
                            .clickable(role = Role.Button) { scope.launch { pagerState.animateScrollToPage(i) } })
                    }
                }
            }
        } else if (look == "work") {
            Column(Modifier.fillMaxWidth().heightIn(max = 320.dp).verticalScroll(rememberScrollState()).padding(horizontal = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                participants.forEach { agentId ->
                    LiveAgentCell(api, nav, agentId, agentMap[agentId], stateByAgent[agentId], feed.agents[agentId],
                        sessions[agentId], agentId in watching, {
                            watching = if (agentId in watching) watching - agentId else watching + agentId
                        }, { target = agentId }, ::name, feed.tasks, Modifier.fillMaxWidth().heightIn(min = 150.dp, max = 240.dp))
                }
            }
        } else {
            val themeBg = when (roomTheme) {
                "cafe" -> Color(0xFF2B2118)
                "base" -> Color(0xFF1A252C)
                "space" -> Color(0xFF0E1428)
                else -> Web.chrome
            }
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp).background(themeBg, Web.panel).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    participants.forEach { id ->
                        val agent = agentMap[id]
                        val st = stateByAgent[id]
                        val sid = sessions[id]?.id?.takeIf { it.isNotEmpty() }
                        Column(Modifier.width(120.dp).background(Color.White.copy(alpha = .08f), Web.panel)
                            .border(Web.stroke, if (stage?.agent == id) Web.brand else Color.White.copy(alpha = .14f), Web.panel)
                            .padding(8.dp), horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            ChatAvatar(api, id, agent?.name ?: id, "agent", agent?.avatar.orEmpty(), 40.dp)
                            Text(agent?.name ?: id, color = Color.White, style = webText(12, FontWeight.SemiBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            st?.let {
                                Text(LIVE_STATE_LABEL[it.state] ?: it.state, color = stateColor(it.state), style = webText(10, FontWeight.Bold))
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (sid != null) QuietButton({ stagePin = RoomStage("live", id, sessionId = sid) }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                                    Text("Watch", color = Web.brand, style = webText(11))
                                }
                                QuietButton({ target = id }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                                    Text("Step in", color = Color.White, style = webText(11))
                                }
                            }
                        }
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    ROOM_REACTIONS.forEach { e ->
                        QuietButton({ burst = e }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text(e) }
                    }
                    burst?.let { Text("$it  (on this screen)", color = Web.sideText, style = MaterialTheme.typography.labelSmall) }
                }
            }
            if (stage != null) {
                val stageSession = stage.agent?.let(sessions::get)?.takeIf { it.id.isNotEmpty() }
                RoomStageView(api, nav, stage, stageSession, feed.tasks, ::name,
                    Modifier.fillMaxWidth().height(210.dp).padding(horizontal = 12.dp),
                    pinned = stagePin != null, pin = { stagePin = it }, stop = { stagePin = null })
            }
        }

        if (activeTarget.isNotEmpty()) {
            LiveStepInBar(api, nav, origin, activeTarget, participants, ::name, { target = it }, link)
        }
    }
}

@Composable
private fun LiveAgentCell(
    api: Api,
    nav: Nav,
    agentId: String,
    agent: Agent?,
    st: ThreadAgentState?,
    data: JSONObject?,
    session: SessionInfo?,
    watching: Boolean,
    toggleWatch: () -> Unit,
    onStepIn: () -> Unit,
    name: (String) -> String,
    tasks: List<JSONObject>,
    modifier: Modifier,
) {
    val cell = computeCellStage(agentId, data, session, watching)
    val usage = remember(data) {
        listOfNotNull(
            data?.str("model"),
            data?.takeUnless { it.isNull("context") }?.optDouble("context")?.takeIf { !it.isNaN() }?.let { "context ${it.roundToInt()}%" },
            data?.takeUnless { it.isNull("planRemaining") }?.optDouble("planRemaining")?.takeIf { !it.isNaN() }?.let { "plan ${it.roundToInt()}% left" },
            data?.optLong("tokens")?.takeIf { it > 0L }?.let { "$it tokens" },
        ).joinToString(" · ")
    }
    Column(modifier.background(Web.surface, Web.panel).border(Web.stroke, Web.border, Web.panel).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ChatAvatar(api, agentId, agent?.name ?: agentId, "agent", agent?.avatar.orEmpty(), 22.dp)
            Text(agent?.name ?: agentId, style = webText(13, FontWeight.Bold), maxLines = 1, overflow = TextOverflow.Ellipsis)
            st?.let {
                Text(LIVE_STATE_LABEL[it.state] ?: it.state,
                    Modifier.background(stateColor(it.state).copy(alpha = .14f), Web.control).padding(horizontal = 6.dp, vertical = 1.dp),
                    color = stateColor(it.state), style = webText(10, FontWeight.Bold))
            }
            Spacer(Modifier.weight(1f))
            if (session != null && session.id.isNotEmpty()) {
                QuietButton(toggleWatch, contentPadding = PaddingValues(horizontal = 6.dp)) {
                    Text(if (watching) "Latest" else "Watch", style = webText(12, FontWeight.SemiBold))
                }
            }
            QuietButton(onStepIn, contentPadding = PaddingValues(horizontal = 6.dp)) {
                Text("Step in", style = webText(12, FontWeight.SemiBold))
            }
        }
        if (usage.isNotEmpty()) Text(usage, color = Web.muted, style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (cell == null) {
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.CenterStart) {
                Text("No screen yet.", color = Web.muted, style = MaterialTheme.typography.bodySmall)
            }
        } else if (cell.kind == "live" && session != null && session.id.isNotEmpty()) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                key(session.id) {
                    TerminalScreen(api, session, null, nav::signedOut, showHeader = false)
                }
            }
        } else {
            RoomStageView(api, nav, cell, session, tasks, name, Modifier.weight(1f).fillMaxWidth(),
                pinned = false, pin = {}, stop = {})
        }
    }
}

@Composable
private fun LiveStepInBar(
    api: Api,
    nav: Nav,
    origin: ThreadOrigin,
    agent: String,
    participants: List<String>,
    name: (String) -> String,
    setTarget: (String) -> Unit,
    link: String,
) {
    val scope = rememberCoroutineScope()
    var text by remember { mutableStateOf("") }
    var priv by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun send() {
        val line = text.trim()
        if (line.isEmpty() || busy) return
        busy = true
        error = null
        scope.launch {
            val base = "api/workspaces/${enc(origin.workspace)}/channels/"
            val ok = apiAttempt(nav, { error = it }) {
                if (priv) {
                    api.post(base + enc("dm-$agent") + "/messages", json("text" to "$line\n\nAbout this thread: $link"))
                } else {
                    api.post(base + enc(origin.channel) + "/messages", json("text" to "@${name(agent)} $line", "thread" to origin.thread))
                }
                true
            }
            if (ok == true) text = ""
            busy = false
        }
    }

    Column(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (participants.size > 1) {
                Choice("", agent, participants.map { it to name(it) }, modifier = Modifier.widthIn(max = 120.dp)) { setTarget(it) }
            }
            WebField(text, { text = it.take(4000) }, Modifier.weight(1f), enabled = !busy, singleLine = true,
                placeholder = { Text(if (priv) "Only ${name(agent)} sees this…" else "Tell ${name(agent)}…") })
            PrimaryButton(::send, enabled = !busy && text.isNotBlank(), contentPadding = PaddingValues(horizontal = 12.dp)) {
                Text("Send", style = webText(12, FontWeight.SemiBold))
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CheckLabel("Private (DM)", priv, enabled = !busy) { priv = it }
            error?.let { Text(it, color = Web.errorInk, style = MaterialTheme.typography.labelSmall) }
        }
    }
}

@Composable
internal fun LiveRoomPip(
    api: Api,
    summary: ThreadLiveSummary,
    agents: List<Agent>,
    where: String,
    onReturn: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val agentMap = remember(agents) { agents.associateBy(Agent::id) }
    val statusColor = when {
        summary.needs || summary.failed > 0 -> Web.error
        summary.live -> Web.working
        else -> Web.ok
    }
    val label = when {
        summary.needs -> "Needs you"
        summary.live -> "Live"
        summary.failed > 0 -> "Failed"
        else -> "Finished"
    }
    Surface(
        modifier = modifier,
        shape = Web.panel,
        color = Web.chrome,
        border = androidx.compose.foundation.BorderStroke(1.dp, statusColor),
        shadowElevation = 6.dp,
    ) {
        Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.clickable(role = Role.Button, onClick = onReturn),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.size(8.dp).background(statusColor, CircleShape))
                Column {
                    Text(label, color = Color.White, style = webText(12, FontWeight.Bold))
                    Text(where, color = Web.sideText, style = MaterialTheme.typography.labelSmall, maxLines = 1)
                }
                Row(horizontalArrangement = Arrangement.spacedBy((-6).dp)) {
                    summary.agents.take(4).forEach { a ->
                        val agent = agentMap[a.id]
                        ChatAvatar(api, a.id, agent?.name ?: a.id, "agent", agent?.avatar.orEmpty(), 22.dp)
                    }
                }
            }
            ShellIcon("Close the mini room", CLOSE_ICON, Color.White, onClose)
        }
    }
}

@Composable
internal fun ThreadDiscussBar(
    api: Api,
    nav: Nav,
    ws: Workspace,
    channel: String,
    threadId: String,
    rootText: String,
    agents: List<Agent>,
    seen: Int,
) {
    if (channel.startsWith("dm-")) return
    val url = "api/workspaces/${enc(ws.id)}/channels/${enc(channel)}/threads/${enc(threadId)}/discussion"
    val scope = rememberCoroutineScope()
    val agentMap = remember(agents) { agents.associateBy(Agent::id) }
    fun name(id: String) = agentMap[id]?.name ?: id

    var discussion by remember(url) { mutableStateOf<ThreadDiscussion?>(null) }
    var open by remember(url) { mutableStateOf(false) }
    var busy by remember(url) { mutableStateOf(false) }
    var error by remember(url) { mutableStateOf<String?>(null) }

    LaunchedEffect(url, seen) {
        apiAttempt(nav, {}) { api.get(url) }?.let { discussion = parseThreadDiscussion(it) }
    }

    val d = discussion
    Column(Modifier.fillMaxWidth().background(Web.surface2).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (d != null && d.phase != "ended") {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Discussion", style = webText(13, FontWeight.Bold), color = Web.text)
                val status = if (d.phase == "summary") "${name(d.current.orEmpty())} is summing up"
                else "Round ${d.round} of ${d.rounds} · ${name(d.current.orEmpty())}'s turn"
                Text(status, Modifier.weight(1f), color = Web.muted, style = MaterialTheme.typography.bodySmall,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                OutlineButton({
                    if (busy) return@OutlineButton
                    busy = true
                    error = null
                    scope.launch {
                        apiAttempt(nav, { error = it }) { parseThreadDiscussion(api.post("$url/stop")) }
                            ?.let { discussion = it }
                        busy = false
                    }
                }, Modifier.height(30.dp), enabled = !busy) { Text("Stop", style = webText(12, FontWeight.SemiBold)) }
            }
        } else if (!open) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton({ open = true }, Modifier.height(30.dp), enabled = ws.agents.size >= 2) {
                    Text("Discuss", style = webText(12, FontWeight.SemiBold))
                }
                Text("Agents take turns on a topic, right in this thread.", color = Web.muted,
                    style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        } else {
            val ordered = remember(ws.agents, ws.lead) {
                ws.agents.filterNot { it == ws.lead } + listOfNotNull(ws.lead?.takeIf { it in ws.agents })
            }
            var topic by remember(rootText) { mutableStateOf(rootText.lineSequence().firstOrNull().orEmpty().take(200)) }
            var picked by remember(ordered) { mutableStateOf(ordered.take(3).toSet()) }
            var rounds by remember { mutableIntStateOf(2) }
            val who = ordered.filter { it in picked }
            val valid = topic.isNotBlank() && who.size in 2..6

            WebField(topic, { topic = it.take(500) }, Modifier.fillMaxWidth(), label = "Topic", singleLine = true)
            Text("Who speaks, in this order (2 to 6)", style = webText(12, FontWeight.SemiBold), color = Web.muted)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                ordered.forEach { id ->
                    val label = name(id) + if (id == ws.lead) " (sums up)" else ""
                    CheckLabel(label, id in picked) { on ->
                        picked = if (on) picked + id else picked - id
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Choice("Rounds", rounds.toString(), listOf("1" to "1", "2" to "2", "3" to "3")) {
                    rounds = it.toIntOrNull() ?: 2
                }
                Spacer(Modifier.weight(1f))
                QuietButton({ open = false; error = null }, enabled = !busy) { Text("Cancel") }
                PrimaryButton({
                    if (!valid || busy) return@PrimaryButton
                    busy = true
                    error = null
                    scope.launch {
                        val started = apiAttempt(nav, { error = it }) {
                            val body = json("topic" to topic.trim(), "participants" to JSONArray(who), "rounds" to rounds)
                            parseThreadDiscussion(api.post(url, body))
                        }
                        if (started != null) {
                            discussion = started
                            open = false
                        }
                        busy = false
                    }
                }, enabled = valid && !busy) { Text(if (busy) "Starting…" else "Start") }
            }
        }
        error?.let { Text(it, color = Web.errorInk, style = MaterialTheme.typography.labelSmall) }
    }
    HorizontalDivider(color = Web.border)
}
