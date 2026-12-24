@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package dev.conclavehub

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject?.rows(key: String) = this?.optJSONArray(key).objects { it }
internal fun String.rows() = JSONArray(this).objects { it }
internal fun JSONObject.id() = getString("id")

internal fun ago(at: Long): String {
    val seconds = ((System.currentTimeMillis() - at) / 1000).coerceAtLeast(0)
    return when {
        seconds < 60 -> "${seconds}s ago"
        seconds < 3600 -> "${seconds / 60}m ago"
        seconds < 86400 -> "${seconds / 3600}h ago"
        else -> "${seconds / 86400}d ago"
    }
}

internal fun dateTime(at: Long): String =
    java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT).format(java.util.Date(at))

internal class WorkData<T> {
    var value by mutableStateOf<T?>(null)
    var error by mutableStateOf<String?>(null)
    internal var revision by mutableIntStateOf(0)
    fun reload() { revision++ }
}

@Composable
internal fun <T> workData(nav: Nav, vararg keys: Any?, poll: Long = 0L, load: suspend () -> T): WorkData<T> {
    val data = remember(*keys) { WorkData<T>() }
    val latest by rememberUpdatedState(load)
    LaunchedEffect(data, data.revision, poll) {
        do {
            val loaded = apiAttempt(nav, { data.error = it }) { latest() }
            if (loaded != null) {
                data.value = loaded
                data.error = null
            }
            if (poll > 0) delay(poll)
        } while (poll > 0)
    }
    return data
}

@Composable
internal fun <T> WorkResult(data: WorkData<T>, content: @Composable (T) -> Unit) {
    data.error?.let { ErrorBanner(it) }
    val value = data.value
    if (value != null) content(value)
    else if (data.error == null) Meta("Loading…")
}

internal class WorkActions {
    var busy by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var status by mutableStateOf<String?>(null)
}

@Composable
internal fun WithWorkActions(nav: Nav, showFeedback: Boolean = true, body: @Composable (WorkActions, (suspend () -> Unit) -> Unit) -> Unit) {
    val scope = rememberCoroutineScope()
    val state = remember { WorkActions() }
    body(state) { action ->
        if (!state.busy) {
            state.error = null
            state.status = null
            state.busy = true
            scope.launch {
                try { apiAttempt(nav, { state.error = it }, action) }
                finally { state.busy = false }
            }
        }
    }
    if (showFeedback) WorkFeedback(state)
}

@Composable
internal fun WorkFeedback(state: WorkActions) {
    state.error?.let { message ->
        Box(Modifier.semantics { liveRegion = LiveRegionMode.Assertive }) { ErrorBanner(message) }
    }
    state.status?.let { message ->
        Box(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) { Meta(message) }
    }
}

@Composable internal fun Head(text: String) { Text(text, style = MaterialTheme.typography.headlineMedium) }
@Composable internal fun Section(text: String) { Text(text, style = MaterialTheme.typography.titleLarge) }
@Composable internal fun Meta(text: String, color: Color = Web.muted) { Text(text, color = color, style = MaterialTheme.typography.bodySmall) }
@Composable internal fun Strong(text: String) { Text(text, fontWeight = FontWeight.SemiBold) }

@Composable
internal fun WorkColumn(modifier: Modifier = Modifier.fillMaxSize(), content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.verticalScroll(rememberScrollState()).padding(start = pageInset(), end = pageInset(), top = 16.dp, bottom = 72.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp), content = content)
}

@Composable
internal fun WorkPage(content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        WorkColumn(Modifier.widthIn(max = 1100.dp).fillMaxSize(), content)
    }
}

@Composable
internal fun WorkBox(modifier: Modifier = Modifier.fillMaxWidth(), content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.background(Web.surface, Web.panel).border(Web.stroke, Web.border, Web.panel).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
}

@Composable
internal fun Actions(content: @Composable FlowRowScope.() -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.Center, content = content)
}

@Composable
internal fun WorkButton(label: String, primary: Boolean = false, enabled: Boolean = true, click: () -> Unit) {
    if (primary) PrimaryButton(click, enabled = enabled) { Text(label) }
    else OutlineButton(click, enabled = enabled) { Text(label) }
}

@Composable
internal fun GlyphButton(glyph: String, label: String, enabled: Boolean = true, active: Boolean = false,
                         primary: Boolean = false, color: Color = Web.text, click: () -> Unit) {
    val modifier = Modifier.width(if (primary) 32.dp else 34.dp).semantics { contentDescription = label }
    val fill = when {
        primary && enabled -> Web.accent
        primary -> Web.surface2
        active -> Web.surface2
        else -> Color.Transparent
    }
    WebButton(click, modifier, enabled, if (primary && enabled) Web.accentInk else color, fill, Color.Transparent,
        if (primary) Web.rowHeight else 34.dp, PaddingValues(0.dp)) {
        Text(glyph, Modifier.clearAndSetSemantics {})
    }
}

@Composable
internal fun WorkField(label: String, value: String, lines: Int = 1, hint: String = "", enabled: Boolean = true,
                       change: (String) -> Unit) {
    WebField(value, change, enabled = enabled, label = label, singleLine = lines == 1,
        placeholder = if (hint.isEmpty()) null else ({ Text(hint) }),
        minLines = lines, maxLines = if (lines == 1) 1 else lines + 4,
        modifier = Modifier.fillMaxWidth())
}

@Composable
internal fun WorkTabs(
    labels: List<String>, selected: String, style: TextStyle = MaterialTheme.typography.titleMedium,
    pick: (String) -> Unit,
) {
    Column {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
            labels.forEach { label ->
                val on = label == selected
                Box(Modifier.heightIn(min = Web.smallButtonHeight).selectable(on, role = Role.Tab) { pick(label) },
                    contentAlignment = Alignment.Center) {
                    Text(label, Modifier.padding(horizontal = 12.dp), color = if (on) Web.accent else Web.muted, style = style)
                    if (on) Box(Modifier.matchParentSize(), contentAlignment = Alignment.BottomCenter) {
                        Spacer(Modifier.fillMaxWidth().height(2.dp).background(Web.accent))
                    }
                }
            }
        }
        HorizontalDivider(color = Web.border)
    }
}

/**
 * A page with a list beside it, as the web has. A phone shows the list or, once something is picked, the detail alone.
 * [narrowDetail] says which one a phone shows; [back] returns it to the list.
 */
@Composable
internal fun WorkSplit(narrowDetail: Boolean, back: () -> Unit, backLabel: String, list: @Composable (Modifier) -> Unit, detail: @Composable () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (maxWidth >= Web.desktop - Web.railWidth) Row(Modifier.fillMaxSize()) {
            list(Modifier.width(264.dp).fillMaxHeight())
            Spacer(Modifier.width(1.dp).fillMaxHeight().background(Web.border))
            Box(Modifier.weight(1f).fillMaxHeight()) { detail() }
        } else if (narrowDetail) Column(Modifier.fillMaxSize()) {
            QuietButton(back, Modifier.padding(start = 8.dp, top = 4.dp)) { Text("‹ $backLabel") }
            Box(Modifier.weight(1f)) { detail() }
        } else list(Modifier.fillMaxSize())
    }
}

@Composable
internal fun WorkNav(title: String, action: String?, add: () -> Unit, modifier: Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.background(Web.surface2).padding(top = 12.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            if (action != null) WorkButton(action, primary = true, click = add)
        }
        content()
    }
}

@Composable
internal fun WorkNavItem(name: String, sub: String, selected: Boolean, click: () -> Unit, icon: @Composable (() -> Unit)? = null) {
    Box(Modifier.fillMaxWidth().background(if (selected) Web.accentSoft else Color.Transparent)
        .selectable(selected, role = Role.Tab, onClick = click)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 38.dp).padding(start = 16.dp, end = 12.dp, top = 6.dp, bottom = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            icon?.invoke()
            Column(Modifier.weight(1f)) {
                Text(name, color = if (selected) Web.accent else Web.text, style = MaterialTheme.typography.labelLarge,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (sub.isNotEmpty()) Text(sub, color = Web.muted,
                    style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (selected) Box(Modifier.matchParentSize(), contentAlignment = Alignment.CenterStart) {
            Spacer(Modifier.width(3.dp).fillMaxHeight().background(Web.accent))
        }
    }
}

/** The web's empty state: what would be here, and the one thing to do about it. */
@Composable
internal fun EmptyBox(title: String, text: String, action: @Composable (() -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().background(Web.surface2, Web.panel).border(Web.stroke, Web.border, Web.panel)
        .padding(horizontal = 20.dp, vertical = 28.dp), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, style = MaterialTheme.typography.titleLarge)
        Text(text, Modifier.widthIn(max = 520.dp), color = Web.muted, style = MaterialTheme.typography.bodyMedium,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        if (action != null) Box(Modifier.padding(top = 6.dp)) { action() }
    }
}

/** A row of choices where one is on: views, periods, filters. */
@Composable
internal fun Segments(options: List<String>, selected: String, modifier: Modifier = Modifier, pick: (String) -> Unit) {
    Row(modifier.horizontalScroll(rememberScrollState()).background(Web.surface3, Web.row).padding(2.dp)) {
        options.forEach { option ->
            val on = option == selected
            Box(Modifier.heightIn(min = Web.rowHeight).background(if (on) Web.surface else Color.Transparent, Web.control)
                .then(if (on) Modifier.border(Web.stroke, Web.border, Web.control) else Modifier)
                .selectable(on, role = Role.Tab) { pick(option) }.padding(horizontal = 12.dp), contentAlignment = Alignment.Center) {
                Text(option, color = if (on) Web.accent else Web.text2, style = MaterialTheme.typography.labelLarge, maxLines = 1)
            }
        }
    }
}

internal enum class Tone { Plain, Good, Warn, Bad, Info }

@Composable
internal fun Tag(text: String, tone: Tone = Tone.Plain) {
    val (fill, ink) = when (tone) {
        Tone.Plain -> Web.surface3 to Web.text2
        Tone.Good -> Web.successFill to Web.successInk
        Tone.Warn -> Web.warnFill to Web.warnInk
        Tone.Bad -> Web.errorFill to Web.errorInk
        Tone.Info -> Web.infoFill to Web.infoInk
    }
    Text(text, Modifier.background(fill, androidx.compose.foundation.shape.CircleShape).padding(horizontal = 8.dp, vertical = 1.dp),
        color = ink, style = webText(12, FontWeight.SemiBold, 18), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

internal const val PAGE_SIZE = 8

/** Cuts a list into pages, as the web does; keeps the page when the list reloads. */
@Composable
internal fun <T> Paged(items: List<T>, vararg keys: Any?, size: Int = PAGE_SIZE, row: @Composable (T) -> Unit) {
    var page by remember(*keys) { mutableIntStateOf(0) }
    val pages = (items.size + size - 1) / size
    val at = page.coerceIn(0, (pages - 1).coerceAtLeast(0))
    items.drop(at * size).take(size).forEach { row(it) }
    if (pages > 1) Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        WorkButton("‹ Newer", enabled = at > 0) { page = at - 1 }
        Meta("${at + 1} of $pages")
        WorkButton("Older ›", enabled = at < pages - 1) { page = at + 1 }
    }
}

@Composable
internal fun Facts(vararg rows: Pair<String, String>) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        rows.forEach { (name, value) ->
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(name, Modifier.width(104.dp), color = Web.muted)
                Text(value.ifEmpty { "—" }, Modifier.weight(1f))
            }
        }
    }
}

@Composable
internal fun Excerpt(label: String, value: String) {
    var open by remember { mutableStateOf(false) }
    QuietButton({ open = !open }) { Text(label) }
    if (open) PlainExcerpt(value)
}

@Composable
internal fun PlainExcerpt(value: String) {
    androidx.compose.foundation.text.selection.SelectionContainer {
        Text(value, Modifier.fillMaxWidth().background(Web.surface2, Web.control).padding(10.dp), fontFamily = Web.mono)
    }
}

@Composable
internal fun ConfirmWork(prompt: String, action: String, close: () -> Unit, confirm: () -> Unit) {
    AlertDialog(onDismissRequest = close, text = { Text(prompt) },
        confirmButton = { QuietButton({ close(); confirm() }) { Text(action) } },
        dismissButton = { QuietButton(close) { Text("Cancel") } })
}

@Composable
internal fun installedClis(api: Api, nav: Nav) = workData(nav, api) {
    api.get("api/clis").rows().filter { it.optString("kind") == "agent" && it.optBoolean("installed") }
        .map { it.id() to it.optString("name", it.optString("label", it.id())) }
}

internal suspend fun Api.openSession(id: String, nav: Nav) {
    val session = sessions().find { it.id == id } ?: error("Session not found.")
    nav.push(Screen.Terminal(session))
}
