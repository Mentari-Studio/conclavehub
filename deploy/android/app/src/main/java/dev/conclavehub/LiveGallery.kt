package dev.conclavehub

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.text.BreakIterator
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.roundToInt

/** The tiles of the Live Room and the rules behind them, as in the web's tile.js, tile-activity.js and room-logic.js. */
internal enum class RoomMood(val label: String, val pose: String) {
    Needs("Needs approval", "needs"), Speaking("Speaking", "listening"), Working("Working", "working"),
    Waiting("Waiting", "listening"), Done("Finished", "done"), Idle("Idle", "listening"), Offline("Offline", "listening"),
}

/** How an agent looks in the room, by the same order of rules as the web's `tileState`. */
internal fun roomMood(approval: Boolean, speaking: Boolean, active: Boolean, session: SessionInfo?, queued: Boolean, finished: Boolean) = when {
    approval -> RoomMood.Needs
    speaking -> RoomMood.Speaking
    active -> RoomMood.Working
    session == null -> RoomMood.Offline
    session.isWorking -> RoomMood.Working
    queued -> RoomMood.Waiting
    finished -> RoomMood.Done
    else -> RoomMood.Idle
}

internal data class TileInfo(
    val model: String?, val tokens: Long?, val plan: Int?, val context: Int?, val test: Boolean?,
    val doing: String?, val detail: String?, val since: Long?, val warnings: List<String>,
)

private fun JSONObject.percent(key: String) = if (isNull(key)) null else optDouble(key).takeIf { !it.isNaN() }?.roundToInt()

internal fun tileInfo(data: JSONObject?): TileInfo {
    val active = data?.optJSONObject("active")
    val doing = active?.let { toolLabel(it.optString("name"), it.str("step")) }
    return TileInfo(
        data?.str("model")?.let(::modelLabel), data?.takeUnless { it.isNull("tokens") }?.optLong("tokens"),
        data?.percent("planRemaining"), data?.percent("context"),
        data?.takeUnless { it.isNull("test") }?.optBoolean("test"),
        doing, active?.str("detail").takeIf { doing != "Speaking" }, active?.optLong("at"),
        listOfNotNull("Quiet 3 min".takeIf { data?.optBoolean("quiet") == true }, "Failed".takeIf { data?.optBoolean("failed") == true },
            "Repeated".takeIf { data?.optBoolean("repeated") == true }, "Loop".takeIf { data?.optBoolean("loop") == true }),
    )
}

private val toolKinds = listOf(
    Regex("(^|_)say$|^speak") to "Speaking",
    Regex("^(bash|shell|exec_command|run_command|terminal)$") to "Terminal",
    Regex("^(read|view|cat|read_file|notebookread)$") to "Reading",
    Regex("^(edit|write|multiedit|apply_patch|str_replace\\w*|notebookedit|write_file)$") to "Editing",
    Regex("^(grep|glob|search|find|ls|list\\w*)$") to "Searching",
    Regex("web_?(fetch|search)|browser|navigate") to "Browsing",
    Regex("todo|plan") to "Planning",
    Regex("^(task|agent)$|delegate|assign") to "Delegating",
)

/** A tool call in words: mcp__conclavehub__web_search -> Browsing, Bash -> Terminal. */
internal fun toolLabel(name: String, step: String? = null): String {
    val short = name.substringAfterLast("__").lowercase()
    val label = toolKinds.firstOrNull { it.first.containsMatchIn(short) }?.second
    return if (label == "Terminal" && step != null) step
    else label ?: short.replace(Regex("[_-]+"), " ").trim().replaceFirstChar(Char::uppercase)
}

/** claude-opus-5-5 -> Opus 5.5; anything else is shown as sent. */
internal fun modelLabel(model: String): String {
    val id = model.removePrefix("models/")
    val (family, major, minor) = Regex("^claude-(opus|sonnet|haiku|fable)-(\\d+)(?:-(\\d{1,2}))?(?:-|$)", RegexOption.IGNORE_CASE)
        .find(id)?.destructured ?: return id
    return family.lowercase().replaceFirstChar(Char::uppercase) + " " + major + if (minor.isEmpty()) "" else ".$minor"
}

/** 34s, 1:34, 1:02:05. */
internal fun stepClock(ms: Long): String {
    val s = ms.coerceAtLeast(0) / 1000
    return if (s < 60) "${s}s" else roomClock(ms).removePrefix("0")
}

/** 08:16, 1:02:05. */
internal fun roomClock(ms: Long): String {
    val s = ms.coerceAtLeast(0) / 1000
    val tail = String.format(Locale.ROOT, "%02d:%02d", s % 3600 / 60, s % 60)
    return if (s >= 3600) "${s / 3600}:$tail" else tail
}

internal data class SpokenLine(val by: String, val text: String, val ms: Long)

/** A message as the sentences shown one after another, each for about as long as it takes to read. */
internal fun speechLines(by: String, text: String): List<SpokenLine> =
    text.replace(Regex("```[\\s\\S]*?```"), " code block ").lines().flatMap { raw ->
        val line = raw.replace(Regex("""^\s*(#{1,6}|>|[-*]|\d+\.)\s+|\*\*|[`~]"""), "").trim()
        val cuts = BreakIterator.getSentenceInstance(Locale.ENGLISH).apply { setText(line) }
        generateSequence(cuts.first() to cuts.next()) { it.second to cuts.next() }.takeWhile { it.second != BreakIterator.DONE }
            .map { line.substring(it.first, it.second).trim() }.filter { it.isNotEmpty() }.toList()
    }.map { SpokenLine(by, it, (it.length * 55L).coerceIn(1100L, 6200L)) }

internal data class GalleryFit(val cols: Int, val width: Float)

/** The column count that gives `n` people the largest 16:9 tiles in a w x h room. */
internal fun galleryLayout(n: Int, w: Float, h: Float, gap: Float): GalleryFit = (1..n.coerceAtLeast(1)).map { cols ->
    val rows = (n + cols - 1) / cols
    GalleryFit(cols, minOf((w - gap * (cols - 1)) / cols, (h - gap * (rows - 1)) / rows * 16 / 9).coerceAtLeast(0f))
}.maxBy { it.width }

/** Room the page dots take under the tiles. */
internal const val PAGER_HEIGHT = 38f

/** How many of `n` tiles one page shows, so that no tile drops under its smallest height. */
internal fun gridPageSize(n: Int, w: Float, h: Float, gap: Float, phone: Boolean): Int {
    fun fits(k: Int, height: Float): Boolean {
        if (!phone) return galleryLayout(k, w, height, gap).width * 9 / 16 >= 150
        val rows = if (n <= 2) k else (k + 1) / 2
        return (height - gap * (rows - 1)) / rows >= 200
    }
    if (n <= 1 || fits(n, h)) return n.coerceAtLeast(1)
    return (n - 1 downTo 2).firstOrNull { fits(it, h - PAGER_HEIGHT) } ?: 1
}

internal data class FocusFit(val cols: Int, val rows: Int, val camera: Float)

/** Speaker view beside the camera: how many columns and rows of other people, and how wide the camera is. */
internal fun focusSideFit(n: Int, w: Float, h: Float, gap: Float, maxCols: Int): FocusFit {
    val maxRows = ((h + gap) / (90 + gap)).toInt().coerceIn(1, 3)
    return (1..minOf(maxCols, n.coerceAtLeast(1))).mapNotNull { cols ->
        val rows = ((n + cols - 1) / cols).coerceIn(1, maxRows)
        val tile = (h - gap * (rows - 1)) / rows * 16 / 9
        val camera = w - cols * (tile + gap)
        if (camera < tile * 1.5f || camera < w * .4f) null
        else FocusFit(cols, maxRows, camera) to abs(ln(camera / h / 2)) + (if (cols * maxRows < n) 1f else 0f) + if (camera < w / 2) .5f else 0f
    }.minByOrNull { it.second }?.first ?: FocusFit(1, maxRows, minOf(h * 16 / 9, w * .7f))
}

internal const val CHAT_ICON = "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
internal const val SCREEN_ICON = "M3 4h18v12H3zM8 20h8M12 16v4"
internal const val PIN_ICON = "M16 4l4 4-4 3v5l-3 3-4-4-5 5m5-5-4-4 3-3h5z"
internal const val NOTE_ICON = "M2 6h20v12H2zM22 6l-10 7L2 6"
private const val TERMINAL_ICON = "M4 17l6-6-6-6M12 19h8"

private val tileShape = RoundedCornerShape(12.dp)
private val glass = Color(0x8C000000)
private val good = Color(0xFF3DB887)

// Calm backdrops, one for each person, so faces are easy to tell apart.
private val backdrops = listOf(0xFF3C5A60, 0xFF4B4668, 0xFF6B5848, 0xFF3F5F4C, 0xFF6A4650, 0xFF405678).map(::Color)

@Composable
private fun Chip(text: String, modifier: Modifier = Modifier, fill: Color = glass, ink: Color = Color.White, size: Int = 11) =
    Text(text, modifier.background(fill, CircleShape).padding(horizontal = 7.dp, vertical = 2.dp), color = ink,
        style = webText(size, FontWeight.SemiBold, size + 4), maxLines = 1, overflow = TextOverflow.Ellipsis)

@Composable
private fun Tile(
    seed: String, speaking: Boolean, lit: Boolean, modifier: Modifier,
    face: @Composable (Dp) -> Unit, overlay: @Composable BoxScope.(Boolean) -> Unit,
) {
    val color = backdrops[(seed.hashCode() and Int.MAX_VALUE) % backdrops.size]
    BoxWithConstraints(modifier.clip(tileShape)
        .background(Brush.verticalGradient(listOf(color, color.copy(red = color.red * .7f, green = color.green * .7f, blue = color.blue * .7f))))
        .then(if (speaking) Modifier.border(3.dp, Web.ok, tileShape) else if (lit) Modifier.border(2.dp, Web.accent, tileShape) else Modifier)) {
        val size = (minOf(maxHeight, maxWidth) * .62f).coerceAtMost(260.dp)
        val roomy = maxWidth >= 420.dp
        Box(Modifier.matchParentSize(), contentAlignment = Alignment.Center) { face(size) }
        overlay(roomy)
    }
}

/** The state over the name, bottom left. */
@Composable
private fun BoxScope.Who(name: String, state: String, fill: Color, open: (() -> Unit)?) =
    Column(Modifier.align(Alignment.BottomStart).padding(6.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Chip(state, fill = fill, size = 10)
        Chip(name, Modifier.widthIn(max = 150.dp).then(if (open == null) Modifier else Modifier.clip(CircleShape)
            .clickable(role = Role.Button, onClickLabel = "Activity for $name", onClick = open)))
    }

/** What is said now, over the name bar; the room's caption line takes its place when captions are on. */
@Composable
private fun BoxScope.Bubble(text: String) =
    Text(text, Modifier.align(Alignment.BottomCenter).padding(start = 12.dp, end = 12.dp, bottom = 46.dp)
        .background(Color(0xE60E2A30), Web.panel).padding(horizontal = 10.dp, vertical = 5.dp),
        color = Color.White, style = webText(13, FontWeight.Medium, 18), maxLines = 3, overflow = TextOverflow.Ellipsis)

@Composable
private fun RoundButton(icon: String, label: String, on: Boolean = false, enabled: Boolean = true, click: () -> Unit) =
    Box(Modifier.size(34.dp).clip(CircleShape).background(if (on) Web.accent else Color(0xB8000000))
        .semantics { contentDescription = label }.clickable(enabled, role = Role.Button, onClick = click), contentAlignment = Alignment.Center) {
        WebIcon(icon, Color.White.copy(alpha = if (enabled) 1f else .4f), Modifier.size(16.dp))
    }

/** Plan left, as a battery. */
@Composable
private fun Battery(plan: Int?) = Row(verticalAlignment = Alignment.CenterVertically) {
    Box(Modifier.size(19.dp, 10.dp).border(1.5.dp, Color.White.copy(alpha = .85f), RoundedCornerShape(2.dp)).padding(2.dp)) {
        if (plan != null) Box(Modifier.fillMaxHeight().fillMaxWidth(plan.coerceIn(0, 100) / 100f).background(if (plan < 20) Web.brand else good))
    }
    Box(Modifier.size(2.dp, 3.dp).background(Color.White.copy(alpha = .85f)))
}

@Composable
private fun Mark(harness: String) = Box(Modifier.size(19.dp).background(Color.White, CircleShape), contentAlignment = Alignment.Center) {
    val mark = harnessMarks[harness]
    if (mark == null) Text(harness.take(1).uppercase(), color = Web.chrome, style = webText(11, FontWeight.Bold, 13))
    else {
        val path = remember(mark) { PathParser().parsePathString(mark.path).toPath().apply { fillType = PathFillType.EvenOdd } }
        Canvas(Modifier.size(12.dp)) { scale(size.width / 24f, size.height / 24f, pivot = Offset.Zero) { drawPath(path, Color(mark.color)) } }
    }
}

/** Tokens, plan left, tool and model, and the time on this step: top right, as on the web. */
@Composable
private fun BoxScope.Usage(info: TileInfo, harness: String, roomy: Boolean) =
    Column(Modifier.align(Alignment.TopEnd).padding(6.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            Chip((info.tokens?.let(::compactCount) ?: "—") + if (roomy) " tok" else "", Modifier.semantics {
                contentDescription = info.tokens?.let { "Tokens used: $it" } ?: "Token usage unavailable"
            }, size = 10)
            Row(Modifier.background(glass, CircleShape).padding(horizontal = 6.dp, vertical = 2.dp).semantics(mergeDescendants = true) {
                contentDescription = info.plan?.let { "Plan usage: $it% left" } ?: "Plan usage unavailable"
            }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Battery(info.plan)
                Text(info.plan?.let { "$it%" } ?: "—", color = Color.White, style = webText(10, FontWeight.SemiBold, 14))
            }
        }
        Row(Modifier.widthIn(max = 160.dp).background(Color(0xEB1E6AD4), CircleShape).padding(end = 7.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            if (harness.isNotEmpty()) Mark(harness)
            Text(info.model ?: "Model —", Modifier.padding(vertical = 2.dp), color = Color.White, style = webText(10, FontWeight.SemiBold, 14),
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        info.since?.let { since ->
            var now by remember(since) { mutableLongStateOf(System.currentTimeMillis()) }
            LaunchedEffect(since) { while (true) { delay(1000); now = System.currentTimeMillis() } }
            Chip(stepClock(now - since), fill = if (now - since < 60_000) glass else Web.alert, size = 10)
        }
    }

/** Three bars for the round trip to the server. */
@Composable
private fun Signal(ping: Long) = Row(Modifier.size(27.dp, 21.dp).background(Color(0xB8000000), CircleShape).padding(horizontal = 7.dp, vertical = 5.dp)
    .semantics { contentDescription = "Connection: ping $ping ms" }, verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
    val level = if (ping < 200) 3 else if (ping < 600) 2 else 1
    val fill = if (level == 3) good else if (level == 2) Web.brand else Web.alert
    listOf(.4f, .7f, 1f).forEachIndexed { i, height ->
        Box(Modifier.weight(1f).fillMaxHeight(height).background(if (i < level) fill else Color.White.copy(alpha = .28f)))
    }
}

/** What a tile can do; null hides or disables its button. */
internal class TileActions(val pinned: Boolean, val pin: () -> Unit, val terminal: (() -> Unit)?, val note: () -> Unit, val detail: () -> Unit)

@Composable
internal fun AgentTile(
    api: Api, id: String, agent: Agent?, mood: RoomMood, info: TileInfo, ping: Long?, said: String?, three: Boolean, mini: Boolean, lit: Boolean,
    actions: TileActions, modifier: Modifier,
) {
    val name = agent?.name ?: id
    var open by remember(id) { mutableStateOf(false) }
    val active = info.doing != null
    Tile(id, mood == RoomMood.Speaking, lit, modifier.semantics { contentDescription = "$name, ${mood.label}" }
        .clickable(role = Role.Button, onClickLabel = "Show what you can do with $name") { open = !open },
        { size ->
            val still = @Composable { ChatAvatar(api, id, name, "agent", agent?.avatar.orEmpty(), size, pixels = 384) }
            if (agent == null || !three) still()
            else CharacterView(api, agent, if (mood == RoomMood.Working && !active) "listening" else mood.pose, mood == RoomMood.Speaking,
                true, Modifier.fillMaxSize(), still)
        }) { roomy ->
        Column(Modifier.align(Alignment.TopStart).padding(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (open) Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                RoundButton(PIN_ICON, if (actions.pinned) "Unpin $name" else "Pin $name", actions.pinned) { open = false; actions.pin() }
                RoundButton(TERMINAL_ICON, "Show $name's terminal, view only", enabled = actions.terminal != null) { open = false; actions.terminal?.invoke() }
                RoundButton(NOTE_ICON, "Private message to $name") { open = false; actions.note() }
            } else if (!mini) {
                if (roomy) agent?.role?.substringBefore(':')?.trim()?.takeIf { it.isNotEmpty() }?.let { Chip(it, Modifier.widthIn(max = 160.dp)) }
                info.doing?.let { Chip(if (roomy && info.detail != null) "$it  ${info.detail}" else it, Modifier.widthIn(max = if (roomy) 260.dp else 100.dp)) }
                info.warnings.forEach { Chip(it, fill = Color(0xE0C8352B)) }
            }
        }
        if (!mini) Usage(info, agent?.cli.orEmpty(), roomy)
        said?.let { Bubble(it) }
        Who(name, mood.label, when (mood) {
            RoomMood.Needs, RoomMood.Offline -> Web.alert
            RoomMood.Speaking, RoomMood.Done -> Web.ok
            RoomMood.Working -> Web.working
            else -> glass
        }, actions.detail)
        Column(Modifier.align(Alignment.BottomEnd).padding(6.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (!mini) info.test?.let { Chip(if (it) "✓ Tests passed" else "✕ Tests failed", fill = if (it) Color(0xE61F8C5A) else Color(0xE0C8352B), size = 10) }
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                Box(Modifier.size(27.dp, 21.dp).background(Color(0xB8000000), CircleShape).semantics {
                    contentDescription = "Runs on: " + (agent?.host?.takeIf { it != "local" } ?: "This computer")
                }, contentAlignment = Alignment.Center) { WebIcon(SCREEN_ICON, Color.White, Modifier.size(13.dp)) }
                if (!mini && ping != null) Signal(ping)
            }
        }
    }
}

@Composable
internal fun MeTile(api: Api, me: Account, three: Boolean, lit: Boolean, modifier: Modifier) {
    val name = me.displayName?.ifBlank { null } ?: me.username
    Tile(me.username, false, lit, modifier, face = { size ->
        val still = @Composable { ChatAvatar(api, me.username, name, if (me.avatar.isNotEmpty()) "agent" else "human", me.avatar, size, pixels = 384) }
        if (three) CharacterView(api, remember(name) { Agent("user:" + me.username, name, "", "") }, "listening", false, true, Modifier.fillMaxSize(), still)
        else still()
    }) {
        Who(name, "In room", glass, null)
        Chip("You", Modifier.align(Alignment.BottomEnd).padding(6.dp), Web.brand, Color(0xFF3A2600))
    }
}
