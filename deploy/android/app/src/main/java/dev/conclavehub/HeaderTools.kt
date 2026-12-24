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

/** One plan's share left: a weekly window first, since that is the one that stops work for days. */
internal fun planLeft(u: JSONObject): Int? {
    val windows = u.rows("windows")
    val gemini = windows.filter { it.optString("group").equals("gemini", ignoreCase = true) }
    val weekly = gemini.ifEmpty { windows }.firstOrNull { it.optString("id") == "sevenDay" || it.optString("label").contains("week", ignoreCase = true) }
    val pct = (weekly?.str("remainingPct") ?: u.str("remainingPct"))?.toDoubleOrNull() ?: return null
    return Math.round(pct).toInt().coerceIn(0, 100)
}

/** Share left over all plans and free services that report one, or null when none does. */
internal fun usageLeft(usage: List<JSONObject>): Int? =
    usage.filter { it.optString("tier") == "subscription" || it.optString("tier") == "free" }.mapNotNull(::planLeft)
        .takeIf { it.isNotEmpty() }?.let { Math.round(it.average()).toInt() }

internal fun usageLabel(u: JSONObject) = u.optString("label", u.optString("source"))
    .replace("OpenRouter (free models)", "OpenRouter Free").replace("OpenCode Zen (free models)", "OpenCode Zen")

internal fun usageColor(pct: Int?): Color = when {
    pct == null -> Web.muted
    pct < 15 -> Web.error
    pct < 35 -> Web.brand
    else -> Web.ok
}

/** "3d 4h" until a moment, or null when it has passed. */
internal fun untilShort(at: Long, now: Long = System.currentTimeMillis()): String? {
    val minutes = (at - now) / 60_000
    if (minutes <= 0) return null
    val days = minutes / 1440
    val hours = minutes % 1440 / 60
    return when {
        days > 0 -> "${days}d" + if (hours > 0) " ${hours}h" else ""
        hours > 0 -> "${hours}h" + if (minutes % 60 > 0) " ${minutes % 60}m" else ""
        else -> "${minutes}m"
    }
}

@Composable
internal fun SafetyPill(api: Api, nav: Nav, connection: Connection, compact: Boolean) {
    val status = workData(nav, api, connection == Connection.Connected, poll = 60_000L) { JSONObject(api.get("api/security/status")) }
    val active = status.value?.optBoolean("active") ?: return
    val ink = if (active) Color(0xFF5FD38D) else Web.brand
    val label = if (active) "Safety Net" else "Safety Check"
    Row(Modifier.height(28.dp).semantics(mergeDescendants = true) {
        contentDescription = if (active) "Safety Net is on. Open safety settings." else "Safety Net needs a check. Open safety settings."
    }.border(1.dp, ink.copy(alpha = .4f), CircleShape).clickable(role = Role.Button) { nav.push(Screen.Global(Destination.Settings, "Safety")) }
        .padding(horizontal = if (compact) 6.dp else 10.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        WebIcon("M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10M9 12l2 2 4-4", ink, Modifier.size(15.dp))
        if (!compact) Text(label, color = ink, style = webText(12, FontWeight.SemiBold, 16))
    }
}

@Composable
internal fun UsageRing(api: Api, nav: Nav, events: Live) {
    val usage = workData(nav, api, events.generation) { api.get("api/agents/usage").rows() }
    LaunchedEffect(events, usage) { events.events.collect { (name, _) -> if (name == "agent:usage") usage.reload() } }
    var open by remember { mutableStateOf(false) }
    val list = usage.value.orEmpty()
    val left = usageLeft(list)
    Box {
        Box(Modifier.size(Web.rowHeight).semantics { contentDescription = "Usage" + (left?.let { ", $it% left" } ?: "") }
            .clickable(role = Role.Button) { open = true; usage.reload() }, contentAlignment = Alignment.Center) {
            Canvas(Modifier.size(18.dp)) {
                val stroke = androidx.compose.ui.graphics.drawscope.Stroke(2.5.dp.toPx(), cap = androidx.compose.ui.graphics.StrokeCap.Round)
                drawCircle(Color.White.copy(alpha = .24f), style = stroke)
                if (left != null) drawArc(usageColor(left), -90f, 360f * left / 100, false, style = stroke)
            }
        }
        WebMenu(open, { open = false }) {
            Column(Modifier.width(300.dp).padding(horizontal = 14.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Strong("Usage")
                usage.error?.let { Meta(it, Web.errorInk) }
                if (list.isEmpty() && usage.error == null) Meta("No readings yet.")
                listOf("Harness Subscriptions" to list.filter { it.optString("tier") == "subscription" },
                    "Model Providers" to list.filter { it.optString("tier") != "subscription" }).forEach { (title, rows) ->
                    if (rows.isNotEmpty()) Meta(title)
                    rows.forEach { UsageLine(it) }
                }
                WorkButton("Open Usage") { open = false; nav.push(Screen.Global(Destination.Usage)) }
            }
        }
    }
}

@Composable
private fun UsageLine(u: JSONObject) {
    val pct = planLeft(u)
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(usageLabel(u), Modifier.weight(1f), style = webText(13, FontWeight.SemiBold, 18), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Meta(pct?.let { "$it% left" } ?: "—")
        }
        if (pct != null) UsageBar(pct)
    }
}

@Composable
internal fun UsageBar(pct: Int, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().height(6.dp).background(Web.surface3, CircleShape)) {
        Box(Modifier.fillMaxWidth(pct / 100f).fillMaxHeight().background(usageColor(pct), CircleShape))
    }
}
