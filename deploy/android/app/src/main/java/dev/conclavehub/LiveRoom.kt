package dev.conclavehub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** The Live Room of a thread, laid out as on the web (room.js, room-toolbar.js, room-drawer.js, live-room-controls.css). */
private const val SOUND_ON = "M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"
private const val SOUND_OFF = "M11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6"
private const val CAPTIONS = "M3 5h18v14H3zM10 10a2 2 0 1 0 0 4m7-4a2 2 0 1 0 0 4"
private const val MORE = "M5 12h.01M12 12h.01M19 12h.01"
private const val LEAVE = "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"
private const val PEOPLE = "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"
private const val LOG = "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6"
private const val STOP = "M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01"
private const val GRID = "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"
private const val FOCUS = "M3 3h18v12H3zM3 18h5v3H3zM10 18h4v3h-4zM16 18h5v3h-5z"
private const val COLLAPSE = "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"
private const val PREVIOUS = "M19 12H5M12 19l-7-7 7-7"
private const val NEXT = "M5 12h14M12 5l7 7-7 7"

/** Room for a side panel beside the tiles; a narrower screen shows the panel over them. */
internal const val ROOM_BESIDE = 900

/** A button that asks twice: the first press arms it for four seconds. */
private class Confirm(val armed: Boolean, val press: () -> Unit)

@Composable
private fun rememberConfirm(run: () -> Unit): Confirm {
    var armed by remember { mutableStateOf(false) }
    LaunchedEffect(armed) { if (armed) { delay(4000); armed = false } }
    return Confirm(armed) { if (armed) run(); armed = !armed }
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
    title: String,
    workspace: String,
    me: Account,
    turns: List<Message>,
    speaker: TalkSpeakerState,
    threadOpen: Boolean,
    onThread: (Boolean) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val screenSize = LocalConfiguration.current
    val wide = screenSize.screenWidthDp
    val portrait = screenSize.screenHeightDp > wide
    // The web's tablet rule: upright up to 1024 wide, or 900 at most, the view and Stop move into More.
    val folded = (portrait && wide <= 1024) || wide <= ROOM_BESIDE
    val phone = wide <= 640
    val mid = origin.liveRoomId
    val agentMap = remember(agents) { agents.associateBy(Agent::id) }

    var discussion by remember(origin.key) { mutableStateOf<ThreadDiscussion?>(null) }
    val discussionUrl = "api/workspaces/${enc(origin.workspace)}/channels/${enc(origin.channel)}/threads/${enc(origin.thread)}/discussion"
    LaunchedEffect(discussionUrl) {
        if (!origin.channel.startsWith("dm-")) while (true) {
            apiAttempt(nav, {}) { api.get(discussionUrl) }?.let { discussion = parseThreadDiscussion(it) }
            delay(3000)
        }
    }
    val talk = discussion?.takeIf { it.phase != "ended" }
    val participants = remember(summary.tasks, discussion?.participants) {
        (discussion?.participants.orEmpty() + summary.tasks.sortedBy { it.optLong("createdAt") }
            .flatMap { listOf(it.optString("from"), it.optString("to")) }).filter { it.isNotBlank() && it != "human" }.distinct()
    }

    var chatSessions by remember(origin.key) { mutableStateOf<Map<String, SessionInfo>>(emptyMap()) }
    var feed by remember(origin.key) { mutableStateOf(RoomActivityFeed()) }
    var ping by remember(origin.key) { mutableStateOf<Long?>(null) }
    fun name(id: String) = if (id == "human") "You" else agentMap[id]?.name ?: id

    LaunchedEffect(mid, live.generation) {
        live.events.collect { (event, data) ->
            if (event == "agent:meetingActivity" && data.optString("mid") == mid) feed = feed.merge(data)
        }
    }
    LaunchedEffect(mid, live.generation) {
        if (live.generation == 0) return@LaunchedEffect
        try {
            while (true) {
                val previous = feed
                val sent = System.nanoTime()
                val result = apiAttempt(nav, {}) { api.roomActivity(mid, true) }
                ping = if (result == null) null else (System.nanoTime() - sent) / 1_000_000
                if (result != null && result != "null" && previous === feed) feed = RoomActivityFeed().merge(JSONObject(result))
                delay(15_000)
            }
        } finally {
            withContext(NonCancellable) { runCatching { api.roomActivity(mid, false) } }
        }
    }
    LaunchedEffect(origin.workspace, participants) {
        while (participants.isNotEmpty()) {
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

    // New replies are said one sentence at a time: the author's mouth moves and the line shows as a caption.
    val queue = remember(origin.key) { mutableStateListOf<SpokenLine>() }
    var heard by remember(origin.key) { mutableStateOf<Set<String>?>(null) }
    var speech by remember(origin.key) { mutableStateOf<SpokenLine?>(null) }
    LaunchedEffect(turns, participants) {
        if (turns.isEmpty() || participants.isEmpty()) return@LaunchedEffect
        val old = heard
        heard = turns.map { it.id }.toSet()
        val fresh = turns.filter { it.authorId in participants && (old == null || it.id !in old) }
        (if (old == null) fresh.takeLast(1) else fresh).forEach { turn ->
            queue.addAll(speechLines(turn.authorId, turn.text))
            if (old != null) speaker.speak(turn.text, turn.id)
        }
        while (queue.size > 40) queue.removeAt(1)
    }
    LaunchedEffect(origin.key) {
        while (true) {
            val line = snapshotFlow { queue.firstOrNull() }.filterNotNull().first()
            speech = line
            delay(line.ms)
            speech = null
            delay(200)
            queue.removeAt(0)
        }
    }
    val talking = speech?.by ?: talk?.current
    // A new speaker takes the spotlight only once the last one has held it for three seconds.
    var spotlight by remember(origin.key) { mutableStateOf("") }
    var spotlightAt by remember(origin.key) { mutableLongStateOf(0L) }
    LaunchedEffect(talking, participants) {
        if (talking == null || talking == spotlight || talking !in participants) return@LaunchedEffect
        delay((spotlightAt + 3000 - System.currentTimeMillis()).coerceAtLeast(0))
        spotlight = talking
        spotlightAt = System.currentTimeMillis()
    }

    var focus by remember { mutableStateOf(api.deviceInt("liveRoomSpeaker") == 1) }
    var three by remember { mutableStateOf(api.deviceInt("liveRoomFlat") == 0) }
    var captions by remember { mutableStateOf(api.deviceInt("liveRoomCaptionsOff") == 0) }
    val captionsForced = portrait || wide <= 768
    val captionsOn = (captions || captionsForced) && !focus
    fun setFocus(on: Boolean) { focus = on; api.saveDeviceInt("liveRoomSpeaker", if (on) 1 else 0) }
    fun setThree(on: Boolean) { three = on; api.saveDeviceInt("liveRoomFlat", if (on) 0 else 1) }

    val self = "user:" + me.username
    var pin by remember(origin.key) { mutableStateOf<String?>(null) }
    LaunchedEffect(pin) { if (pin != null) { delay(25_000); pin = null } }

    // The shared screen: null for the tiles alone, "follow" for what the room picks, else one agent's terminal.
    var share by remember(origin.key) { mutableStateOf<String?>(null) }
    var stagePin by remember(origin.key) { mutableStateOf<RoomStage?>(null) }
    val stage = when (val shared = share) {
        null -> null
        "follow" -> roomStageView(participants, feed, sessions, stagePin)
        else -> computeCellStage(shared, feed.agents[shared], sessions[shared]?.takeIf { it.id.isNotEmpty() }, true)
    }

    var drawer by remember(origin.key) { mutableStateOf("") }
    var about by remember(origin.key) { mutableStateOf("") }
    var error by remember(origin.key) { mutableStateOf<String?>(null) }
    fun openDrawer(next: String, agent: String = "") {
        drawer = if (drawer == next && about == agent) "" else next
        about = agent
        if (drawer.isNotEmpty()) onThread(false)
    }
    LaunchedEffect(threadOpen) { if (threadOpen) drawer = "" }

    val waiting = remember(summary.agents) { summary.agents.filter { it.state == "needs" }.map { it.id }.toSet() }
    val queued = talk?.queue ?: summary.tasks.filter { it.optString("state") == "queued" }.map { it.optString("to") }
    val spoke = remember(turns) { turns.map { it.authorId }.toSet() }
    val moods = participants.associateWith { id ->
        val data = feed.agents[id]
        roomMood(id in waiting || data?.optBoolean("needsApproval") == true, speech?.by == id, data?.optJSONObject("active") != null,
            sessions[id], id in queued, discussion == null && id in spoke)
    }
    val infos = remember(feed) { feed.agents.mapValues { tileInfo(it.value) } }
    val leave = rememberConfirm(onClose)
    val stop = rememberConfirm {
        scope.launch {
            val failed = stopOpenTasks(api, nav, summary)
            val ended = talk == null || apiAttempt(nav, {}) { discussion = parseThreadDiscussion(api.post("$discussionUrl/stop")); true } == true
            error = "Some work in this room could not be stopped.".takeIf { failed > 0 || !ended }
        }
    }

    val everyone = listOf(self) + participants
    val first = stage?.agent ?: pin ?: if (focus) spotlight.takeIf { it in participants } ?: participants.firstOrNull() else null
    val order = listOfNotNull(first?.takeIf { it in everyone }) + everyone.filterNot { it == first }
    val tile: @Composable (String, Boolean, Modifier) -> Unit = { id, mini, mod ->
        if (id == self) MeTile(api, me, three, pin == id, mod)
        else AgentTile(api, id, agentMap[id], moods[id] ?: RoomMood.Offline, infos[id] ?: tileInfo(null), ping,
            speech?.takeIf { it.by == id && !captionsOn && !mini }?.text, three, mini, pin == id || (focus && id == first),
            TileActions(pin == id, { pin = if (pin == id) null else id },
                if (sessions[id]?.id.isNullOrEmpty()) null else ({ share = if (share == id) null else id }),
                { openDrawer("Private message", id) }, { openDrawer("Activity", id) }), mod)
    }

    Column(modifier.fillMaxSize().background(Web.chrome)) {
        RoomHead(summary, discussion?.topic?.ifBlank { null } ?: title, listOfNotNull(workspace, if (summary.live) "Live" else null,
            talk?.let { "Round ${it.round}/${it.rounds}" }, talk?.summarizer?.let { "Mod: ${name(it)}" }).joinToString(" · "), onClose)
        val needs = participants.filter { moods[it] == RoomMood.Needs }
        if (needs.isNotEmpty()) Text("Needs you · " + needs.joinToString(" / ") { "${name(it)} · approval" },
            Modifier.fillMaxWidth().background(Web.alert).padding(horizontal = 16.dp, vertical = 6.dp), color = Color.White, style = webText(13, FontWeight.SemiBold))
        error?.let { Row(Modifier.fillMaxWidth().background(Web.errorFill).padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(it, Modifier.weight(1f), color = Web.errorInk, style = webText(13))
            ShellIcon("Dismiss error", CLOSE_ICON, Web.errorInk) { error = null }
        } }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val beside = wide > ROOM_BESIDE
            Row(Modifier.fillMaxSize()) {
                Column(Modifier.weight(1f).fillMaxHeight().padding(start = 12.dp, end = 12.dp, top = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        when {
                            participants.isEmpty() -> Text(if (summary.live || summary.needs) "Waiting for agents…" else "Work finished.", color = Web.sideText)
                            stage != null -> StageLayout(order, tile) { mod ->
                                RoomStageView(api, nav, stage, stage.agent?.let { sessions[it] }, feed.tasks, ::name, mod, stagePin != null,
                                    { stagePin = it; if (it != null) share = "follow" }) { share = null }
                            }
                            focus -> FocusLayout(order, if (beside && drawer.isNotEmpty()) 1 else 2, tile)
                            else -> GridLayout(order, wide <= 768, tile)
                        }
                    }
                    if (captionsOn) Caption(api, speech, speech?.by?.let(agentMap::get))
                }
                if (drawer.isNotEmpty() && beside) RoomDrawer(drawer, Modifier.width(320.dp).fillMaxHeight(), everyone.size, { drawer = "" }) {
                    DrawerBody(api, nav, origin, drawer, about, participants, agentMap, me, moods, turns, feed, infos, pin, link, ::name,
                        { pin = if (pin == it) null else it }, { openDrawer("Private message", it) }) { about = it }
                }
            }
            if (drawer.isNotEmpty() && !beside) {
                Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = .4f)).semantics { contentDescription = "Close panel" }.clickable { drawer = "" })
                RoomDrawer(drawer, Modifier.align(Alignment.CenterEnd).widthIn(max = 420.dp).fillMaxWidth(if (phone) 1f else .7f).fillMaxHeight(), everyone.size, { drawer = "" }) {
                    DrawerBody(api, nav, origin, drawer, about, participants, agentMap, me, moods, turns, feed, infos, pin, link, ::name,
                        { pin = if (pin == it) null else it }, { openDrawer("Private message", it) }) { about = it }
                }
            }
        }

        val labels = !(screenSize.screenHeightDp <= 560 && wide > 640)
        val view: @Composable () -> Unit = { ViewChip(focus, three, ::setFocus, ::setThree) }
        val middle: @Composable () -> Unit = {
            Row(horizontalArrangement = Arrangement.spacedBy(if (phone) 0.dp else 6.dp)) {
                BarButton(if (speaker.enabled) SOUND_ON else SOUND_OFF, if (speaker.enabled) "Sound" else "Muted", phone, labels, on = speaker.enabled) { speaker.toggle() }
                if (!captionsForced) BarButton(CAPTIONS, "Captions", phone, labels, on = captions) {
                    captions = !captions
                    api.saveDeviceInt("liveRoomCaptionsOff", if (captions) 0 else 1)
                }
                if (share != null && !folded) BarButton(SCREEN_ICON, "Stop share", phone, labels, on = true) { share = null }
                MoreButton(phone, labels, folded, focus, three, share, summary, stop,
                    participants.filter { !sessions[it]?.id.isNullOrEmpty() }.map { it to name(it) }, ::setFocus, ::setThree,
                    { next, stagePinned -> share = next; stagePin = stagePinned }) { openDrawer(it) }
                BarButton(LEAVE, if (leave.armed) "Confirm?" else "Leave", phone, labels, danger = true, click = leave.press)
            }
        }
        val end: @Composable () -> Unit = {
            Row(horizontalArrangement = Arrangement.spacedBy(if (phone) 0.dp else 6.dp)) {
                BarButton(PEOPLE, "People", phone, labels, plain = true, on = drawer == "People", count = everyone.size) { openDrawer("People") }
                BarButton(CHAT_ICON, "Thread", phone, labels, plain = true, on = threadOpen) { onThread(!threadOpen) }
                if (!phone) BarButton(LOG, "Log", phone, labels, plain = true, on = drawer == "Transcript") { openDrawer("Transcript") }
                if (!folded && summary.open > 0) {
                    VerticalDivider(Modifier.height(44.dp).padding(vertical = 8.dp), color = Color.White.copy(alpha = .18f))
                    BarButton(STOP, if (stop.armed) "Confirm?" else "Stop", phone, labels, plain = true, warn = true, on = stop.armed, click = stop.press)
                }
            }
        }
        if (folded) Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(if (phone) 2.dp else 14.dp, Alignment.CenterHorizontally)) {
            middle()
            end()
        } else Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 8.dp)) {
            Box(Modifier.align(Alignment.CenterStart)) { view() }
            // With the thread beside the room there is no space to centre the middle group between the other two.
            Box(Modifier.align(if (threadOpen) BiasLeft else Alignment.Center)) { middle() }
            Box(Modifier.align(Alignment.CenterEnd)) { end() }
        }
    }
}

private val BiasLeft = androidx.compose.ui.BiasAlignment(-.35f, 0f)

@Composable
private fun RoomHead(summary: ThreadLiveSummary, title: String, status: String, close: () -> Unit) =
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.width(64.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(if (summary.live) "LIVE" else "ENDED", Modifier.background(if (summary.live) Web.alert else Web.muted, Web.control).padding(horizontal = 8.dp, vertical = 2.dp),
                color = Color.White, style = webText(11, FontWeight.Bold, 15))
            var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
            LaunchedEffect(summary.live) { while (summary.live) { now = System.currentTimeMillis(); delay(1000) } }
            Text(roomClock((summary.endedAt ?: now) - summary.startedAt), color = Color.White, style = webText(13, FontWeight.SemiBold, 16))
        }
        Column(Modifier.weight(1f).padding(horizontal = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(title, color = Color.White, style = webHead(15, 20), maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            Text(status, color = Web.sideText, style = webText(12, FontWeight.Normal, 16), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Box(Modifier.width(64.dp), contentAlignment = Alignment.CenterEnd) { ShellIcon("Close Live Room", COLLAPSE, Color.White, close) }
    }

@Composable
private fun PageArrows(page: Int, count: Int, dots: Boolean, go: (Int) -> Unit) =
    Row(Modifier.height(34.dp).background(Color.White.copy(alpha = .1f), CircleShape), verticalAlignment = Alignment.CenterVertically) {
        ShellIcon("Previous people", PREVIOUS, Color.White.copy(alpha = if (page > 0) 1f else .3f)) { if (page > 0) go(page - 1) }
        if (dots) Row(Modifier.padding(horizontal = 4.dp).semantics { contentDescription = "Page ${page + 1} of $count" }, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            repeat(count) { Box(Modifier.size(7.dp).background(Color.White.copy(alpha = if (it == page) 1f else .35f), CircleShape)) }
        } else Text("${page + 1} / $count", color = Web.sideText, style = webText(12, FontWeight.Medium))
        ShellIcon("Next people", NEXT, Color.White.copy(alpha = if (page < count - 1) 1f else .3f)) { if (page < count - 1) go(page + 1) }
    }

@Composable
private fun GridLayout(order: List<String>, phone: Boolean, tile: @Composable (String, Boolean, Modifier) -> Unit) =
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val gap = 10f
        val per = gridPageSize(order.size, maxWidth.value, maxHeight.value, gap, phone)
        val pages = order.chunked(per)
        val wide = maxWidth.value
        val height = maxHeight.value - if (pages.size > 1) PAGER_HEIGHT else 0f
        val pager = rememberPagerState { pages.size }
        val scope = rememberCoroutineScope()
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
            HorizontalPager(pager, Modifier.weight(1f).fillMaxWidth(), pageSpacing = gap.dp) { index ->
                val shown = pages.getOrNull(index).orEmpty()
                // Phones share the whole room between the tiles; wider screens keep them 16:9.
                val fit = if (phone) (if (order.size <= 2) 1 else 2).let { GalleryFit(it, (wide - gap * (it - 1)) / it) }
                    else galleryLayout(shown.size, wide, height, gap)
                val rows = (shown.size + fit.cols - 1) / fit.cols
                val tall = if (phone) (height - gap * (rows - 1)) / rows else fit.width * 9 / 16
                Column(Modifier.fillMaxSize(), Arrangement.spacedBy(gap.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
                    shown.chunked(fit.cols).forEach { row ->
                        Row(horizontalArrangement = Arrangement.spacedBy(gap.dp)) {
                            row.forEach { id -> key(id) { tile(id, false, Modifier.size(fit.width.dp, tall.dp)) } }
                        }
                    }
                }
            }
            if (pages.size > 1) Box(Modifier.height(PAGER_HEIGHT.dp), contentAlignment = Alignment.BottomCenter) {
                PageArrows(pager.currentPage, pages.size, true) { scope.launch { pager.animateScrollToPage(it) } }
            }
        }
    }

/** Speaker view: one large camera, the others in pages beside it, or below it where the room is narrow. */
@Composable
private fun FocusLayout(order: List<String>, maxCols: Int, tile: @Composable (String, Boolean, Modifier) -> Unit) =
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val gap = 8f
        val w = maxWidth.value
        val h = maxHeight.value
        val others = order.drop(1)
        val side = w >= (if (maxCols == 1) 560 else 800) || (w >= 480 && w > h * 1.6f)
        val whole = focusSideFit(others.size, w, h, gap, maxCols)
        val fit = if (!side) FocusFit(3, 1, w) else if (others.size > whole.cols * whole.rows) focusSideFit(others.size, w, h - PAGER_HEIGHT, gap, maxCols) else whole
        val pages = others.chunked(fit.cols * fit.rows).ifEmpty { listOf(emptyList()) }
        var at by remember { mutableIntStateOf(0) }
        val page = at.coerceAtMost(pages.size - 1)
        val rest: @Composable (Float, Float) -> Unit = { width, height ->
            Column(verticalArrangement = Arrangement.spacedBy(gap.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                pages[page].chunked(fit.cols).forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(gap.dp)) { row.forEach { id -> key(id) { tile(id, true, Modifier.size(width.dp, height.dp)) } } }
                }
                if (pages.size > 1) PageArrows(page, pages.size, false) { at = it }
            }
        }
        if (side) Row(Modifier.fillMaxSize(), Arrangement.spacedBy(gap.dp), Alignment.CenterVertically) {
            tile(order.first(), false, Modifier.weight(1f).fillMaxHeight())
            val width = (w - fit.camera - gap * fit.cols) / fit.cols
            val space = h - if (pages.size > 1) PAGER_HEIGHT + gap else 0f
            if (others.isNotEmpty()) rest(width, minOf(width * 9 / 16, (space - gap * (fit.rows - 1)) / fit.rows))
        } else Column(Modifier.fillMaxSize(), Arrangement.spacedBy(gap.dp), Alignment.CenterHorizontally) {
            tile(order.first(), false, Modifier.weight(1f).fillMaxWidth())
            val width = (w - gap * 2) / 3
            if (others.isNotEmpty()) rest(width, width * 9 / 16)
        }
    }

/** A shared screen takes the room; the people become a small strip. */
@Composable
private fun StageLayout(order: List<String>, tile: @Composable (String, Boolean, Modifier) -> Unit, stage: @Composable (Modifier) -> Unit) =
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (maxWidth >= 700.dp) Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            stage(Modifier.weight(1f).fillMaxHeight())
            LazyColumn(Modifier.width(180.dp).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(order, key = { it }) { tile(it, true, Modifier.fillMaxWidth().aspectRatio(16f / 9f)) }
            }
        } else Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            stage(Modifier.weight(1f).fillMaxWidth())
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                order.forEach { id -> key(id) { tile(id, true, Modifier.size(142.dp, 80.dp)) } }
            }
        }
    }

/** One fixed slot for what is said now, empty or not, so the tiles never move. */
@Composable
private fun Caption(api: Api, speech: SpokenLine?, agent: Agent?) =
    Row(Modifier.padding(top = 8.dp).widthIn(max = 680.dp).fillMaxWidth().height(64.dp).background(Color.White.copy(alpha = .1f), Web.panel)
        .padding(horizontal = 10.dp, vertical = 6.dp).semantics { liveRegion = LiveRegionMode.Polite }, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (speech != null) {
            ChatAvatar(api, speech.by, agent?.name ?: speech.by, "agent", agent?.avatar.orEmpty(), 28.dp)
            Column {
                Text(listOfNotNull(agent?.name ?: speech.by, agent?.role?.substringBefore(':')?.trim()?.ifEmpty { null }).joinToString(" · "),
                    color = Web.brand, style = webText(12, FontWeight.Bold, 16), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(speech.text, color = Color.White, style = webText(13, FontWeight.Normal, 18), maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }

/** A round button of the bar with its label below; `plain` leaves the circle out until it is on. */
@Composable
private fun BarButton(
    icon: String, label: String, phone: Boolean, labels: Boolean, on: Boolean = false, plain: Boolean = false, danger: Boolean = false,
    warn: Boolean = false, count: Int? = null, click: () -> Unit,
) {
    val lit = Color(0xFF3DB887)
    val ink = when {
        danger -> Color(0xFFFF9C97)
        on && !plain -> lit
        else -> Color.White.copy(alpha = .9f)
    }
    val fill = when {
        danger -> Web.alert
        warn && on -> Web.alert
        on -> if (plain) Color.White.copy(alpha = .18f) else lit.copy(alpha = .2f)
        plain -> Color.Transparent
        else -> Color.White.copy(alpha = .12f)
    }
    Column(Modifier.widthIn(min = if (phone) 44.dp else 52.dp).clip(Web.panel).semantics(mergeDescendants = true) { if (!labels) contentDescription = label }
        .clickable(role = Role.Button, onClick = click), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.height(44.dp).widthIn(min = if (!danger) 44.dp else if (phone) 52.dp else 64.dp).background(fill, CircleShape)
            .then(if (warn && !on) Modifier.border(1.dp, Color.White.copy(alpha = .22f), CircleShape) else Modifier).padding(horizontal = if (count == null) 0.dp else 10.dp),
            Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
            WebIcon(icon, if (danger) Color.White else if (warn && !on) Color(0xFFFF9C97) else ink, Modifier.size(18.dp))
            if (count != null) Text("$count", color = ink, style = webText(14, FontWeight.SemiBold))
        }
        if (labels) Text(label, color = if (on || danger) ink else Color.White.copy(alpha = .72f), style = webText(11, FontWeight.Medium, 14), maxLines = 1)
    }
}

@Composable
private fun ViewChip(focus: Boolean, three: Boolean, setFocus: (Boolean) -> Unit, setThree: (Boolean) -> Unit) = Box {
    var open by remember { mutableStateOf(false) }
    Row(Modifier.height(44.dp).clip(CircleShape).border(1.dp, Color.White.copy(alpha = .22f), CircleShape)
        .clickable(role = Role.Button, onClickLabel = "Layout and avatars") { open = true }.padding(horizontal = 14.dp),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        WebIcon(if (focus) FOCUS else GRID, Color.White, Modifier.size(18.dp))
        Text(if (focus) "Speaker" else "Grid", color = Color.White, style = webText(14, FontWeight.SemiBold))
        WebIcon("M6 9l6 6 6-6", Color.White, Modifier.size(14.dp))
    }
    WebMenu(open, { open = false }) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Meta("Layout")
            Segments(listOf("Grid", "Speaker"), if (focus) "Speaker" else "Grid") { setFocus(it == "Speaker") }
            Meta("Avatars")
            Segments(listOf("Avatar", "3D avatar"), if (three) "3D avatar" else "Avatar") { setThree(it == "3D avatar") }
        }
    }
}

@Composable
private fun MoreButton(
    phone: Boolean, labels: Boolean, folded: Boolean, focus: Boolean, three: Boolean, share: String?, summary: ThreadLiveSummary, stop: Confirm,
    terminals: List<Pair<String, String>>, setFocus: (Boolean) -> Unit, setThree: (Boolean) -> Unit, setShare: (String?, RoomStage?) -> Unit, openDrawer: (String) -> Unit,
) = Box {
    var open by remember { mutableStateOf(false) }
    BarButton(MORE, "More", phone, labels) { open = true }
    WebMenu(open, { open = false }) {
        @Composable
        fun item(label: String, ink: Color = Web.text, stay: Boolean = false, run: () -> Unit) =
            WebMenuItem({ Text(label, color = ink, style = webText(14)) }, { if (!stay) open = false; run() })
        if (folded) {
            item(if (focus) "Switch to grid" else "Focus speaker") { setFocus(!focus) }
            item(if (three) "Use avatars" else "Use 3D avatars") { setThree(!three) }
            HorizontalDivider(color = Web.border)
        }
        if (share == null) {
            item("Follow shared screen") { setShare("follow", null) }
            item("Share tasks") { setShare("follow", RoomStage("tasks")) }
            terminals.forEach { (id, name) -> item("$name · terminal (view only)") { setShare(id, null) } }
        } else item("Show gallery") { setShare(null, null) }
        HorizontalDivider(color = Web.border)
        item("Transcript") { openDrawer("Transcript") }
        item("Decisions") { openDrawer("Decisions") }
        item("Delegation tree") { openDrawer("Delegation tree") }
        if (folded && summary.open > 0) item(if (stop.armed) "Confirm stop" else "Stop room tasks", Web.error, stay = !stop.armed, run = stop.press)
    }
}

@Composable
private fun RoomDrawer(tab: String, modifier: Modifier, people: Int, close: () -> Unit, body: @Composable () -> Unit) =
    Column(modifier.background(Web.surface)) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(if (tab == "People") "People ($people)" else tab, Modifier.weight(1f), style = webHead(15, 20))
            ShellIcon("Close panel", CLOSE_ICON, onClick = close)
        }
        HorizontalDivider(color = Web.border)
        body()
    }

@Composable
private fun DrawerBody(
    api: Api, nav: Nav, origin: ThreadOrigin, tab: String, about: String, participants: List<String>, agents: Map<String, Agent>, me: Account,
    moods: Map<String, RoomMood>, turns: List<Message>, feed: RoomActivityFeed, infos: Map<String, TileInfo>, pin: String?, link: String,
    name: (String) -> String, setPin: (String) -> Unit, note: (String) -> Unit, setAbout: (String) -> Unit,
) {
    if (tab == "Transcript") {
        if (turns.isEmpty()) Box(Modifier.padding(16.dp)) { Meta("Messages of this thread appear here.") }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 64.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            items(turns, key = { it.id }) { turn ->
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    ChatAvatar(api, turn.authorId, turn.authorName, turn.authorKind, agents[turn.authorId]?.avatar.orEmpty(), 32.dp)
                    Column(Modifier.weight(1f)) {
                        Text(turn.authorName, style = webText(14, FontWeight.Bold))
                        ChatBody(turn.text)
                    }
                }
            }
        }
        return
    }
    if (tab == "Private message") {
        Column(Modifier.padding(top = 12.dp)) {
            key(about) { LiveStepInBar(api, nav, origin, about.ifEmpty { participants.first() }, participants, name, setAbout, link, private = true) }
        }
        return
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 64.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (tab) {
            "People" -> {
                val self = "user:" + me.username
                PersonRow(me.displayName?.ifBlank { null } ?: me.username, "(you)", "In room", pin == self, { setPin(self) }, null) {
                    ChatAvatar(api, me.username, me.username, if (me.avatar.isNotEmpty()) "agent" else "human", me.avatar, 24.dp)
                }
                participants.forEach { id ->
                    PersonRow(name(id), "", moods[id]?.label.orEmpty(), pin == id, { setPin(id) }, { note(id) }) {
                        ChatAvatar(api, id, name(id), "agent", agents[id]?.avatar.orEmpty(), 24.dp)
                    }
                }
            }
            "Decisions" -> turns.lastOrNull { it.discussionSummary }?.let { ChatBody(it.text, collapse = false) }
                ?: Meta("Summaries and decisions posted in the thread appear here.")
            "Delegation tree" -> {
                Meta("Who handed work to whom in this room.")
                if (feed.tasks.isEmpty()) Meta("No delegations in this room.")
                feed.tasks.groupBy { it.optString("from") }.forEach { (from, tasks) ->
                    Text(name(from), style = webText(14, FontWeight.Bold))
                    tasks.distinctBy { it.optString("to") }.forEach {
                        Text("└ ${name(it.optString("to"))} · ${it.optString("state")}", Modifier.padding(start = 12.dp), style = webText(13))
                    }
                }
            }
            "Activity" -> {
                val info = infos[about] ?: tileInfo(null)
                Text(name(about), style = webText(15, FontWeight.Bold))
                val last = feed.agents[about]?.optJSONArray("calls").objects { it }.lastOrNull()
                listOfNotNull(
                    "State" to moods[about]?.label.orEmpty(),
                    agents[about]?.role?.ifBlank { null }?.let { "Role" to it },
                    info.doing?.let { "Now" to listOfNotNull(it, info.detail).joinToString(" · ") }
                        ?: last?.let { "Last" to listOfNotNull(toolLabel(it.optString("name"), it.str("step")), it.str("detail")).joinToString(" · ") },
                    info.model?.let { "Model" to it },
                    info.tokens?.let { "Tokens" to "%,d".format(it) },
                    info.plan?.let { "Plan" to "$it% left" },
                    info.context?.let { "Context" to "$it% used" },
                    info.test?.let { "Tests" to if (it) "Passed" else "Failed" },
                    info.warnings.joinToString(" · ").ifEmpty { null }?.let { "Warning" to it },
                ).forEach { (label, value) ->
                    Row { Box(Modifier.width(76.dp)) { Meta(label) }; Text(value, Modifier.weight(1f), style = webText(13)) }
                }
            }
        }
    }
}

@Composable
private fun PersonRow(name: String, tag: String, state: String, pinned: Boolean, pin: () -> Unit, note: (() -> Unit)?, face: @Composable () -> Unit) =
    Row(Modifier.fillMaxWidth().heightIn(min = 40.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        face()
        Text(listOf(name, tag).filter { it.isNotEmpty() }.joinToString(" "), Modifier.weight(1f), style = webText(14, FontWeight.SemiBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Meta(state)
        ShellIcon(if (pinned) "Unpin $name" else "Pin $name", PIN_ICON, if (pinned) Web.accent else Web.muted, pin)
        if (note != null) ShellIcon("Private message to $name", NOTE_ICON, Web.muted, note)
    }
