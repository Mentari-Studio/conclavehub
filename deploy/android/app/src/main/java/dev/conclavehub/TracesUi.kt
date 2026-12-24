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

private val PHASES = listOf("all", "ingress", "routing", "launch", "sop", "delegation", "runtime", "finish", "errors")

internal fun traceMatches(event: JSONObject, phase: String) = when (phase) {
    "all" -> true
    "errors" -> event.optString("level") == "error" || event.optString("level") == "warn"
    else -> event.optString("phase") == phase
}

internal fun traceDelta(ms: Long) = when {
    ms <= 0 -> "+0ms"
    ms < 1000 -> "+${ms}ms"
    ms < 60_000 -> "+" + String.format(java.util.Locale.ROOT, "%.1f", ms / 1000.0) + "s"
    else -> "+${ms / 60_000}m${ms % 60_000 / 1000}s"
}

@Composable
internal fun TracesPage(api: Api, nav: Nav) {
    val traces = workData(nav, api) { api.get("api/traces?limit=80").rows() }
    var picked by remember { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    WorkPage {
        WorkPageHeading("Traces", "Flight recorder timeline from your prompt through routing, launch, delegation and completion.") {
            WorkButton("Refresh", click = traces::reload)
        }
        WorkResult(traces) { all ->
            if (all.isEmpty()) EmptyBox("No traces recorded yet", "Send a message or run a task to capture end-to-end flight recorder events.")
            else BoxWithConstraints {
                val wide = maxWidth >= 800.dp
                val id = picked ?: if (wide) all.first().optString("traceId") else null
                val list: @Composable () -> Unit = {
                    WebField(query, { query = it }, Modifier.fillMaxWidth(), label = "", singleLine = true, placeholder = { Text("Search traces") })
                    val q = query.trim().lowercase()
                    val shown = all.filter { t -> q.isEmpty() || listOf("traceId", "firstSummary", "lastSummary").any { q in t.optString(it).lowercase() } }
                    if (shown.isEmpty()) Meta("No trace matches.")
                    Paged(shown, q) { t -> TraceRow(t, t.optString("traceId") == id) { picked = t.optString("traceId") } }
                }
                val detail: @Composable () -> Unit = {
                    if (id != null) key(id) { TraceDetail(api, nav, id) { picked = null; traces.reload() } }
                }
                if (wide) Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    WorkBox(Modifier.width(320.dp)) { list() }
                    WorkBox(Modifier.weight(1f)) { detail() }
                } else if (id == null) WorkBox { list() }
                else Column {
                    QuietButton({ picked = null }) { Text("‹ All traces") }
                    WorkBox { detail() }
                }
            }
        }
    }
}

@Composable
private fun TraceRow(t: JSONObject, on: Boolean, click: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(if (on) Web.accentSoft else Color.Transparent, Web.row)
        .selectable(on, role = Role.Tab, onClick = click).padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(t.optString("traceId"), Modifier.weight(1f), fontFamily = Web.mono, style = MaterialTheme.typography.bodySmall,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Meta(ago(t.optLong("updatedAt")))
        }
        Text(t.str("firstSummary") ?: t.optString("lastSummary"), maxLines = 2, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodySmall)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Tag("${t.optInt("eventCount")} events")
            if (t.optInt("errorCount") > 0) Tag("${t.optInt("errorCount")} err", Tone.Bad)
            if (t.optInt("warnCount") > 0) Tag("${t.optInt("warnCount")} warn", Tone.Warn)
        }
    }
}

@Composable
private fun TraceDetail(api: Api, nav: Nav, id: String, removed: () -> Unit) {
    val path = "api/traces/${enc(id)}"
    val events = workData(nav, api, id) { JSONObject(api.get(path)).rows("events") }
    var phase by remember { mutableStateOf("all") }
    var asking by remember { mutableStateOf(false) }
    val clipboard = androidx.compose.ui.platform.LocalContext.current.getSystemService(android.content.ClipboardManager::class.java)
    Text(id, fontFamily = Web.mono, style = MaterialTheme.typography.titleSmall)
    WithWorkActions(nav) { state, run ->
        Actions {
            WorkButton("Copy JSON", enabled = !state.busy) {
                run {
                    val bundle = JSONObject(api.get("$path/dump")).toString(2)
                    clipboard?.setPrimaryClip(android.content.ClipData.newPlainText("trace", bundle))
                    state.status = "Copied the trace to the clipboard."
                }
            }
            WorkButton("Delete", enabled = !state.busy) { asking = true }
        }
        if (asking) ConfirmWork("Delete trace \"$id\" from disk?", "Delete", { asking = false }) { run { api.delete(path); removed() } }
    }
    WorkResult(events) { all ->
        Meta("${all.size} recorded events")
        Segments(PHASES, phase) { phase = it }
        val start = all.firstOrNull()?.optLong("ts") ?: 0L
        val shown = all.filter { traceMatches(it, phase) }
        if (shown.isEmpty()) Meta("No events match the selected phase filter.")
        Paged(shown, phase) { TraceEvent(it, start) }
    }
}

@Composable
private fun TraceEvent(e: JSONObject, start: Long) {
    val tone = when (e.optString("level")) { "error" -> Tone.Bad; "warn" -> Tone.Warn; else -> Tone.Plain }
    val clock = remember { java.text.SimpleDateFormat("HH:mm:ss.SSS", java.util.Locale.ROOT) }
    Column(Modifier.fillMaxWidth().background(if (tone == Tone.Bad) Web.errorFill else Web.surface2, Web.row).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Actions {
            Text(clock.format(java.util.Date(e.optLong("ts"))), fontFamily = Web.mono, style = MaterialTheme.typography.bodySmall)
            Meta(traceDelta(e.optLong("ts") - start))
            Tag(e.optString("phase"), if (tone == Tone.Plain) Tone.Info else tone)
            Text(e.optString("kind"), fontFamily = Web.mono, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall)
        }
        Text(e.optString("summary"), style = MaterialTheme.typography.bodySmall)
        e.optJSONObject("data")?.takeIf { it.length() > 0 }?.let { Excerpt("Payload", it.toString(2)) }
    }
}
