package dev.conclavehub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import kotlin.math.roundToInt

/** The faces of the Live Room: one 16:9 tile for each agent and one for the reader, as in the web meeting. */
internal const val CHAT_ICON = "M21 12a8 8 0 0 1-11.6 7.2L4 20l1-4.6A8 8 0 1 1 21 12z"
internal const val LEAVE_ICON = "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"
internal const val SCREEN_ICON = "M3 4h18v12H3zM8 20h8M12 16v4"

internal data class TileInfo(val state: String, val doing: String, val model: String?, val tokens: String?, val plan: Int?)

internal fun agentTile(data: JSONObject?, state: ThreadAgentState?): TileInfo = TileInfo(
    state?.state ?: if (data?.optJSONObject("active") != null) "working" else "done",
    state?.doing.orEmpty(),
    data?.str("model")?.substringAfterLast('/'),
    data?.optLong("tokens")?.takeIf { it > 0L }?.let { if (it >= 1000) "${it / 1000}K tok" else "$it tok" },
    data?.takeUnless { it.isNull("planRemaining") }?.optDouble("planRemaining")?.takeIf { !it.isNaN() }?.roundToInt(),
)

/** The column count that gives the largest 16:9 tiles for `n` people; tiles never go under `minWidth`, the page scrolls instead. */
internal fun tileColumns(n: Int, width: Float, height: Float, gap: Float, minWidth: Float): Int {
    val most = ((width + gap) / (minWidth + gap)).toInt().coerceIn(1, n.coerceAtLeast(1))
    return (1..most).maxBy { cols ->
        val rows = (n + cols - 1) / cols
        minOf((width - gap * (cols - 1)) / cols, (height - gap * (rows - 1)) / rows * 16f / 9f)
    }
}

private val tileShape = RoundedCornerShape(12.dp)
private val glass = Color(0x99101C20)

// Calm backdrops, one for each person, so faces are easy to tell apart.
private val backdrops = listOf(0xFF3C5A60, 0xFF4B4668, 0xFF6B5848, 0xFF3F5F4C, 0xFF6A4650, 0xFF405678).map(::Color)

@Composable
private fun Chip(text: String, modifier: Modifier = Modifier, fill: Color = glass, ink: Color = Color.White) =
    Text(text, modifier.background(fill, CircleShape).padding(horizontal = 8.dp, vertical = 2.dp), color = ink,
        style = webText(11, FontWeight.SemiBold, 15), maxLines = 1, overflow = TextOverflow.Ellipsis)

@Composable
private fun Tile(seed: String, speaking: Boolean, modifier: Modifier, wide: Boolean = false, face: @Composable (androidx.compose.ui.unit.Dp) -> Unit, overlay: @Composable BoxScope.(Boolean) -> Unit) {
    val color = backdrops[(seed.hashCode() and Int.MAX_VALUE) % backdrops.size]
    BoxWithConstraints(modifier.then(if (wide) Modifier else Modifier.aspectRatio(16f / 9f)).clip(tileShape)
        .background(Brush.verticalGradient(listOf(color, color.copy(red = color.red * .7f, green = color.green * .7f, blue = color.blue * .7f))))
        .then(if (speaking) Modifier.border(3.dp, Web.ok, tileShape) else Modifier)) {
        val size = (minOf(maxHeight, maxWidth) * .62f).coerceAtMost(260.dp)
        Box(Modifier.matchParentSize(), contentAlignment = Alignment.Center) { face(size) }
        overlay(maxWidth < 210.dp)
    }
}

@Composable
internal fun AgentTile(api: Api, id: String, agent: Agent?, info: TileInfo?, speaking: Boolean, modifier: Modifier, wide: Boolean = false, click: () -> Unit) {
    val name = agent?.name ?: id
    val state = LIVE_STATE_LABEL[info?.state] ?: "In room"
    Tile(id, speaking, modifier.semantics(mergeDescendants = true) { contentDescription = "$name, $state" }
        .clickable(role = Role.Button, onClickLabel = "Show $name's screen", onClick = click), wide,
        { size ->
            val still = @Composable { ChatAvatar(api, id, name, "agent", agent?.avatar.orEmpty(), size, pixels = 384) }
            if (agent == null) still()
            else CharacterView(api, agent, info?.state?.takeIf { it == "working" || it == "needs" } ?: "listening", speaking,
                true, Modifier.fillMaxSize(), still)
        }) { small ->
        if (!small && !agent?.role.isNullOrBlank()) Chip(agent?.role.orEmpty(), Modifier.align(Alignment.TopStart).padding(6.dp).widthIn(max = 120.dp))
        if (!small && info != null) Column(Modifier.align(Alignment.TopEnd).padding(6.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            val left = listOfNotNull(info.tokens, info.plan?.let { "$it% left" }).joinToString(" · ")
            if (left.isNotEmpty()) Chip(left)
            info.model?.let { Chip(it, Modifier.widthIn(max = 150.dp), fill = Web.working) }
        }
        val fill = when (info?.state) { "working" -> Web.working; "needs", "failed" -> Web.alert; "done" -> Web.ok; else -> glass }
        // A small tile keeps its middle free for the face.
        if (small) Chip(state, Modifier.align(Alignment.TopStart).padding(6.dp), fill)
        Column(Modifier.align(Alignment.BottomStart).padding(6.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            if (!small) Chip(state, fill = fill)
            Chip(name, Modifier.widthIn(max = 160.dp))
        }
    }
}

@Composable
internal fun MeTile(api: Api, me: Account, modifier: Modifier) {
    val name = me.displayName?.ifBlank { null } ?: me.username
    Tile(me.username, false, modifier, face = { size ->
        ChatAvatar(api, me.username, name, if (me.avatar.isNotEmpty()) "agent" else "human", me.avatar, size, pixels = 384)
    }) {
        Chip(name, Modifier.align(Alignment.BottomStart).padding(6.dp).widthIn(max = 160.dp))
        Chip("You", Modifier.align(Alignment.BottomEnd).padding(6.dp), Web.brand, Color(0xFF3A2600))
    }
}

/** A quiet button on the dark room. */
@Composable
internal fun RoomButton(icon: String, label: String, click: () -> Unit) =
    WebButton(click, Modifier, true, Color.White, Color.White.copy(alpha = .1f), Color.Transparent, Web.rowHeight, PaddingValues(horizontal = 10.dp)) {
        WebIcon(icon, Color.White, Modifier.size(16.dp))
        Text(label, Modifier.padding(start = 6.dp), style = webText(13, FontWeight.SemiBold, 18))
    }
