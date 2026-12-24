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

private val PERIODS = listOf("Today" to "today", "24h" to "24h", "7D" to "7d", "30D" to "30d", "60D" to "60d", "All" to "all")

/** 1234567 -> "1.2M": token counts stay one short word. */
internal fun compactCount(n: Long): String {
    fun short(value: Double, unit: String) = String.format(java.util.Locale.ROOT, "%.1f", value).removeSuffix(".0") + unit
    return when {
        n >= 1_000_000_000 -> short(n / 1e9, "B")
        n >= 1_000_000 -> short(n / 1e6, "M")
        n >= 100_000 -> "${Math.round(n / 1e3)}K"
        n >= 1_000 -> short(n / 1e3, "K")
        else -> n.toString()
    }
}

internal fun costText(n: Double?): String = when {
    n == null -> "No price"
    n > 0 && n < 0.01 -> "<$0.01"
    else -> "$" + String.format(java.util.Locale.ROOT, "%,.2f", n)
}

private fun JSONObject.tokens() = optLong("input") + optLong("cached") + optLong("output")
private fun JSONObject.cost() = if (isNull("cost")) null else optDouble("cost")

@Composable
internal fun UsagePage(api: Api, nav: Nav, live: Live) {
    val usage = workData(nav, api, live.generation) { api.get("api/agents/usage").rows() }
    LaunchedEffect(live, usage) { live.events.collect { (name, _) -> if (name == "agent:usage") usage.reload() } }
    WorkPage {
        WithWorkActions(nav) { state, run ->
            WorkPageHeading("Usage", "How much of each plan is left, and what your agents used.") {
                WorkButton(if (state.busy) "Reading…" else "Read again", enabled = !state.busy) {
                    run {
                        api.post("api/agents/usage/refresh")
                        usage.reload()
                        state.status = "Plan limits refreshed."
                    }
                }
            }
        }
        WorkResult(usage) { all ->
            if (all.isEmpty()) EmptyBox("No plan readings yet", "Sign in to a coding CLI or add a model provider, then read again.")
            listOf("Harness Subscriptions" to all.filter { it.optString("tier") == "subscription" },
                "Model Providers" to all.filter { it.optString("tier") != "subscription" }).forEach { (title, rows) ->
                if (rows.isNotEmpty()) {
                    Section(title)
                    WorkGrid(rows, minWidth = 320) { u, modifier -> LimitCard(u, modifier) }
                }
            }
        }
        UsageStats(api, nav, live)
        Actions {
            WorkButton("Change when agents switch model") { nav.push(Screen.Global(Destination.Settings, "Model priority")) }
        }
    }
}

@Composable
private fun LimitCard(u: JSONObject, modifier: Modifier) {
    val tier = u.optString("tier")
    val pct = u.str("remainingPct")?.toDoubleOrNull()?.let { Math.round(it).toInt().coerceIn(0, 100) }
    val benched = u.optLong("benchedUntil") > System.currentTimeMillis()
    WorkBox(modifier) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(usageLabel(u), Modifier.weight(1f), fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (u.optBoolean("probing")) Tag("Checking…")
            if (benched) Tag("Resting", Tone.Warn)
            when (tier) {
                "local" -> Tag(if ((pct ?: 0) > 0) "Running" else "Not reachable", if ((pct ?: 0) > 0) Tone.Good else Tone.Bad)
                "api", "free" -> if (!benched) (pct == null || pct > 0).let { up -> Tag(if (up) "Ready" else "Limit / Offline", if (up) Tone.Good else Tone.Bad) }
            }
            if (tier != "local") Text(pct?.let { "$it%" } ?: "—", style = MaterialTheme.typography.titleLarge)
        }
        if (tier == "local") return@WorkBox Meta("On this computer, no plan limit." + if ((pct ?: 0) > 0) "" else " Start the model server to use it.")
        val windows = u.rows("windows")
        windows.forEach { w ->
            val left = Math.round(w.optDouble("remainingPct", 0.0)).toInt().coerceIn(0, 100)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                w.str("group")?.let { Tag(it) }
                Text(w.optString("label"), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                Meta("$left% left" + (untilShort(w.optLong("resetsAt"))?.let { " · resets in $it" } ?: ""))
            }
            UsageBar(left)
        }
        if (windows.isEmpty() && pct != null) {
            UsageBar(pct)
            Meta("$pct% left" + (untilShort(u.optLong("resetsAt"))?.let { " · resets in $it" } ?: ""))
        }
        (u.str("note") ?: "No reading".takeIf { pct == null && windows.isEmpty() && tier == "subscription" })?.let { Meta(it) }
    }
}

@Composable
private fun UsageStats(api: Api, nav: Nav, live: Live) {
    var period by remember { mutableStateOf("7D") }
    var metric by remember { mutableStateOf("Tokens") }
    var by by remember { mutableStateOf("Model") }
    val offset = -java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000 // JavaScript's sign
    val stats = workData(nav, api, period, live.generation) {
        JSONObject(api.get("api/agents/usage/stats?period=${PERIODS.first { it.first == period }.second}&tz=$offset"))
    }
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
        Section("Usage statistics")
        Spacer(Modifier.weight(1f))
        Segments(PERIODS.map { it.first }, period, Modifier.weight(3f, fill = false)) { period = it }
    }
    Meta("Tokens your ConclaveHub agents used, read from their coding CLIs on this computer. Nothing you wrote is stored or sent anywhere.")
    WorkResult(stats) { s ->
        val total = s.optJSONObject("totals") ?: JSONObject()
        val requests = total.optLong("requests")
        WorkGrid(listOf(
            Triple("Requests", "%,d".format(requests), ""),
            Triple("Input tokens", compactCount(total.optLong("input")), "Not read from cache"),
            Triple("Cached tokens", compactCount(total.optLong("cached")), "Read from cache"),
            Triple("Output tokens", compactCount(total.optLong("output")), ""),
            Triple("Estimated cost", costText(if (requests == 0L) 0.0 else total.cost()), "Not actual billing"),
        ), minWidth = 150) { (name, value, note), modifier ->
            Column(modifier.border(Web.stroke, Web.border, Web.panel).padding(12.dp)) {
                Meta(name)
                Text(value, style = MaterialTheme.typography.headlineSmall)
                if (note.isNotEmpty()) Meta(note)
            }
        }
        if (requests == 0L) EmptyBox("No usage in this period", "Usage shows up once your agents run Claude Code or Codex sessions. Try a longer period.")
        else {
            WorkBox {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Over time", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    Segments(listOf("Tokens", "Requests", "Cost"), metric) { metric = it }
                }
                UsageChart(s, metric)
            }
            WorkBox {
                Segments(listOf("Model", "Agent", "Workspace"), by) { by = it }
                val rows = s.rows(by.lowercase() + "s").sortedByDescending { it.tokens() }
                val top = rows.firstOrNull()?.tokens()?.coerceAtLeast(1) ?: 1
                Paged(rows, by, period) { r ->
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(r.optString("label"), Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Meta("${compactCount(r.tokens())} · ${"%,d".format(r.optLong("requests"))} requests · ${costText(r.cost())}")
                        }
                        Box(Modifier.fillMaxWidth().height(6.dp).background(Web.surface3, CircleShape)) {
                            Box(Modifier.fillMaxWidth(r.tokens() / top.toFloat()).fillMaxHeight().background(Web.accent, CircleShape))
                        }
                    }
                }
            }
        }
    }
}

/** The buckets of a period with the quiet ones filled in, so a day without use shows as a gap. */
internal fun usageBars(stats: JSONObject, offsetMs: Long): List<JSONObject> {
    val series = stats.rows("series")
    val step = when (stats.optString("bucket")) { "hour" -> 3_600_000L; "day" -> 86_400_000L; else -> 0L }
    if (step == 0L || series.isEmpty()) return series
    val have = series.associateBy { it.optLong("t") }
    val since = stats.optLong("since").takeIf { it > 0 } ?: series.first().optLong("t")
    val first = Math.floorDiv(since + offsetMs, step) * step - offsetMs
    return (first..stats.optLong("until") step step).map { have[it] ?: JSONObject().put("t", it) }
}

@Composable
private fun UsageChart(stats: JSONObject, metric: String) {
    val bars = remember(stats) { usageBars(stats, java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()).toLong()) }
    val field = metric.lowercase()
    var pick by remember(stats) { mutableStateOf<Int?>(null) }
    val peak = bars.maxOfOrNull { it.optDouble(field, 0.0) }?.coerceAtLeast(1e-9) ?: 1.0
    val format = remember(stats) {
        java.text.SimpleDateFormat(when (stats.optString("bucket")) { "hour" -> "d MMM HH:mm"; "month" -> "MMM yyyy"; else -> "d MMM" }, java.util.Locale.getDefault())
    }
    fun label(b: JSONObject): String {
        val value = b.optDouble(field, 0.0)
        return format.format(java.util.Date(b.optLong("t"))) + ": " + if (metric == "Cost") costText(value) else compactCount(value.toLong()) + " " + field
    }
    Meta(pick?.let(bars::getOrNull)?.let(::label) ?: "Tap a bar to read it.")
    Row(Modifier.fillMaxWidth().height(140.dp), horizontalArrangement = Arrangement.spacedBy(if (bars.size > 40) 1.dp else 3.dp), verticalAlignment = Alignment.Bottom) {
        bars.forEachIndexed { i, b ->
            Box(Modifier.weight(1f).fillMaxHeight().semantics { contentDescription = label(b) }.clickable { pick = i }, contentAlignment = Alignment.BottomCenter) {
                val share = (b.optDouble(field, 0.0) / peak).toFloat()
                if (share > 0) Box(Modifier.fillMaxWidth().fillMaxHeight(share.coerceAtLeast(.02f)).background(if (pick == i) Web.accentHover else Web.accent, Web.control))
            }
        }
    }
    Row {
        bars.firstOrNull()?.let { Meta(format.format(java.util.Date(it.optLong("t")))) }
        Spacer(Modifier.weight(1f))
        bars.lastOrNull()?.let { Meta(format.format(java.util.Date(it.optLong("t")))) }
    }
}
