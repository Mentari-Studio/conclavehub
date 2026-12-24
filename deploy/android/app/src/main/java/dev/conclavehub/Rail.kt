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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

internal fun visibleDestinations(admin: Boolean): List<Destination> =
    if (admin) Destination.entries else listOf(Destination.Activity, Destination.Settings)

private const val MORE_ICON = "M5 12h.01M12 12h.01M19 12h.01"
private const val HOME_ICON = "M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5"
private const val STOP_ICON = "M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3zM9.5 9.5v5M14.5 9.5v5"
private const val RESUME_ICON = "M8 5.5v13l10.5-6.5z"

private val RAIL_ITEM = 46.dp
private val TILE = 52.dp

private fun Screen.isOn(destination: Destination) = (this as? Screen.Global)?.destination == destination ||
    (destination == Destination.Sessions && this is Screen.Terminal) || (destination == Destination.Agents && this is Screen.AgentDetail)

/** How many of [total] items fit in [room]; when not all do, one place is kept for "More". */
internal fun railFit(total: Int, room: Int, item: Int): Int {
    val fit = (room / item).coerceAtLeast(0)
    return if (fit >= total) total else (fit - 1).coerceIn(2, total)
}

@Composable
internal fun WorkspaceRail(
    api: Api, admin: Boolean, connection: Connection, workspaces: List<Workspace>, unread: Map<String, Int>,
    mentions: JSONObject, globalBadges: Map<Destination, Int>, active: String?, screen: Screen, canReorder: Boolean,
    nav: Nav, reorder: (Int, Int) -> Unit, onError: (String) -> Unit,
) {
    BoxWithConstraints(Modifier.width(Web.railWidth).fillMaxHeight().background(Web.chrome)) {
        val pages = visibleDestinations(admin).filter { it != Destination.Settings }
        val foot = RAIL_ITEM * (if (admin) 2 else 1) + 20.dp
        val room = maxHeight - foot - TILE * workspaces.size - 51.dp
        val fit = railFit(pages.size, room.value.toInt(), RAIL_ITEM.value.toInt())
        Column(Modifier.fillMaxSize().padding(top = 4.dp, bottom = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            LazyColumn(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                items(workspaces, key = { it.id }) { ws ->
                    val index = workspaces.indexOf(ws)
                    var move by remember { mutableStateOf(false) }
                    val selected = ws.id == active
                    val count = mentions.optInt(ws.id)
                    val hasUnread = (unread[ws.id] ?: 0) > 0
                    Box(
                        Modifier.size(TILE).semantics {
                            contentDescription = ws.name + when { count > 0 -> ", $count mentions"; hasUnread -> ", unread messages"; else -> "" }
                            this.selected = selected
                        }.combinedClickable(role = Role.Button, onLongClickLabel = "Reorder workspace",
                            onLongClick = if (canReorder && workspaces.size > 1) ({ move = true }) else null,
                            onClick = { if (!selected || screen !is Screen.Space) nav.push(Screen.Space(ws)) }),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(Modifier.size(48.dp).then(if (selected) Modifier.border(2.dp, Web.sideText, Web.panel) else Modifier),
                            contentAlignment = Alignment.Center) { WorkspaceLogoTile(api, ws, rail = true, active = selected) }
                        if (count > 0) Badge(Modifier.align(Alignment.BottomEnd), containerColor = Web.alert) {
                            Text(if (count > 99) "99+" else count.toString())
                        } else if (hasUnread) ActionDot(Modifier.align(Alignment.BottomEnd).padding(4.dp))
                        WebMenu(move, { move = false }) {
                            WebMenuItem({ Text("Move up") }, { move = false; reorder(index, index - 1) }, enabled = index > 0)
                            WebMenuItem({ Text("Move down") }, { move = false; reorder(index, index + 1) }, enabled = index < workspaces.lastIndex)
                        }
                    }
                }
                item {
                    Box(Modifier.size(TILE, 40.dp).semantics { contentDescription = "All workspaces" }
                        .clickable(role = Role.Button) { nav.push(Screen.Home) }, contentAlignment = Alignment.Center) {
                        Box(Modifier.size(36.dp).border(1.dp, Color.White.copy(alpha = .32f), Web.panel), contentAlignment = Alignment.Center) {
                            WebIcon(ADD_ICON, Web.sideText)
                        }
                    }
                }
                item { HorizontalDivider(Modifier.padding(vertical = 5.dp).width(40.dp), color = Color.White.copy(alpha = .16f)) }
                items(pages.take(fit)) { page ->
                    RailItem(page.short, page.label, page.icon, screen.isOn(page), globalBadges[page] ?: 0) { nav.push(Screen.Global(page)) }
                }
                if (fit < pages.size) item {
                    var open by remember { mutableStateOf(false) }
                    val hidden = pages.drop(fit)
                    Box {
                        RailItem("More", "More pages", MORE_ICON, hidden.any(screen::isOn), hidden.sumOf { globalBadges[it] ?: 0 }) { open = true }
                        WebMenu(open, { open = false }) {
                            hidden.forEach { page ->
                                WebMenuItem({ Text(page.label) }, { open = false; nav.push(Screen.Global(page)) },
                                    leadingIcon = { WebIcon(page.icon, Web.muted, Modifier.size(18.dp)) },
                                    trailingIcon = if ((globalBadges[page] ?: 0) > 0) ({ ActionDot() }) else null)
                            }
                        }
                    }
                }
            }
            HorizontalDivider(Modifier.padding(vertical = 4.dp).width(40.dp), color = Color.White.copy(alpha = .16f))
            Destination.Settings.let { RailItem(it.short, it.label, it.icon, screen.isOn(it), 0) { nav.push(Screen.Global(it)) } }
            if (admin) EmergencyStop(api, connection, nav, onError) { label, name, icon, on, click ->
                RailItem(label, name, icon, on, 0, danger = true, click = click)
            }
        }
    }
}

@Composable
internal fun ActionDot(modifier: Modifier = Modifier) {
    Box(modifier.size(9.dp).background(Web.alert, CircleShape))
}

@Composable
private fun RailItem(label: String, name: String, icon: String, on: Boolean, count: Int, danger: Boolean = false, click: () -> Unit) {
    val ink = when { danger && !on -> Color(0xFFFFB4B6); on -> Color.White; else -> Web.sideText }
    Column(
        Modifier.size(56.dp, RAIL_ITEM).padding(vertical = 1.dp)
            .background(when { on && danger -> Web.alert; on -> Color.White.copy(alpha = .16f); else -> Color.Transparent }, Web.row)
            .semantics(mergeDescendants = true) { contentDescription = name + if (count > 0) ", $count waiting" else ""; selected = on }
            .clickable(role = Role.Button, onClick = click),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
    ) {
        Box {
            WebIcon(icon, ink, Modifier.size(20.dp))
            if (count > 0) ActionDot(Modifier.align(Alignment.TopEnd).offset(x = 5.dp, y = (-3).dp))
        }
        Text(label, color = ink, style = webText(10, FontWeight.SemiBold, 14), maxLines = 1, softWrap = false)
    }
}

/** Stop → Confirm? (for 4 seconds) → Resume, as on the web. [item] draws the button. */
@Composable
private fun EmergencyStop(api: Api, connection: Connection, nav: Nav, onError: (String) -> Unit,
                          item: @Composable (label: String, name: String, icon: String, on: Boolean, click: () -> Unit) -> Unit) {
    var stopped by remember { mutableStateOf<Boolean?>(null) }
    var asking by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(connection, api.estopRevision) {
        if (connection != Connection.Connected || busy) return@LaunchedEffect
        apiAttempt(nav, {}) { JSONObject(api.get("api/agents/estop")).getBoolean("active") }?.let { stopped = it }
    }
    LaunchedEffect(asking) { if (asking) { delay(4000); asking = false } }
    val active = stopped ?: return
    fun set(on: Boolean) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                apiAttempt(nav, { onError(it ?: "The emergency stop did not change.") }) {
                    JSONObject(api.post("api/agents/estop", JSONObject().put("on", on))).getBoolean("active")
                }?.let { stopped = it }
            } finally { busy = false }
        }
    }
    when {
        active -> item("Resume", "Agents are stopped. Let them run again.", RESUME_ICON, true) { set(false) }
        asking -> item("Confirm?", "Press again to stop every agent now", STOP_ICON, true) { asking = false; set(true) }
        else -> item("Stop", "Emergency stop: stop every agent", STOP_ICON, false) { asking = true }
    }
}

private val PHONE_TABS = listOf(Destination.Activity, Destination.Tasks, Destination.Agents)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PhoneBar(
    api: Api, admin: Boolean, connection: Connection, workspaces: List<Workspace>, unread: Map<String, Int>, mentions: JSONObject,
    globalBadges: Map<Destination, Int>, screen: Screen, nav: Nav, onError: (String) -> Unit,
) {
    var more by remember { mutableStateOf(false) }
    val tabs = PHONE_TABS.filter { it in visibleDestinations(admin) }
    val rest = visibleDestinations(admin).filter { it !in tabs && it != Destination.Settings }
    val waiting = workspaces.any { (unread[it.id] ?: 0) > 0 || mentions.optInt(it.id) > 0 }
    HorizontalDivider(color = Web.border)
    Row(Modifier.fillMaxWidth().height(56.dp).background(Web.surface)) {
        BarItem("Home", HOME_ICON, screen == Screen.Home, waiting) { nav.allWorkspaces() }
        tabs.forEach { page -> BarItem(page.short, page.icon, screen.isOn(page), (globalBadges[page] ?: 0) > 0) { nav.push(Screen.Global(page)) } }
        BarItem("More", MENU_ICON, more || (rest + Destination.Settings).any(screen::isOn), rest.any { (globalBadges[it] ?: 0) > 0 }) { more = true }
    }
    if (more) ModalBottomSheet({ more = false }, containerColor = Web.surface, shape = androidx.compose.foundation.shape.RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp)) {
        fun go(target: Screen) { more = false; nav.push(target) }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 8.dp, end = 8.dp, bottom = 24.dp)) {
            workspaces.forEach { ws ->
                SheetItem(ws.name, dot = (unread[ws.id] ?: 0) > 0 || mentions.optInt(ws.id) > 0, icon = { WorkspaceLogoTile(api, ws, size = 24.dp) }) { go(Screen.Space(ws)) }
            }
            if (workspaces.isNotEmpty()) HorizontalDivider(Modifier.padding(vertical = 6.dp), color = Web.border)
            rest.forEach { page ->
                SheetItem(page.label, dot = (globalBadges[page] ?: 0) > 0, icon = { WebIcon(page.icon, Web.muted) }) { go(Screen.Global(page)) }
            }
            HorizontalDivider(Modifier.padding(vertical = 6.dp), color = Web.border)
            if (admin) SheetItem("Support", icon = { WebIcon(HELP_ICON, Web.muted) }) { go(Screen.Support) }
            Destination.Settings.let { SheetItem(it.label, icon = { WebIcon(it.icon, Web.muted) }) { go(Screen.Global(it)) } }
            if (admin) EmergencyStop(api, connection, nav, onError) { label, _, icon, _, click ->
                SheetItem(if (label == "Stop") "Stop every agent" else label, color = Web.errorInk, icon = { WebIcon(icon, Web.errorInk) }, click = click)
            }
        }
    }
}

@Composable
private fun RowScope.BarItem(label: String, icon: String, on: Boolean, dot: Boolean, click: () -> Unit) {
    val ink = if (on) Web.accent else Web.muted
    Column(Modifier.weight(1f).fillMaxHeight().semantics(mergeDescendants = true) {
        contentDescription = label + if (dot) ", needs you" else ""; selected = on
    }.clickable(role = Role.Tab, onClick = click), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Box {
            WebIcon(icon, ink, Modifier.size(22.dp))
            if (dot) ActionDot(Modifier.align(Alignment.TopEnd).offset(x = 5.dp, y = (-3).dp))
        }
        Text(label, color = ink, style = webText(11, FontWeight.SemiBold, 16), maxLines = 1)
    }
}

@Composable
private fun SheetItem(label: String, dot: Boolean = false, color: Color = Web.text, icon: @Composable () -> Unit, click: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = click).padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        icon()
        Text(label, Modifier.weight(1f), color = color, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (dot) ActionDot()
    }
}
