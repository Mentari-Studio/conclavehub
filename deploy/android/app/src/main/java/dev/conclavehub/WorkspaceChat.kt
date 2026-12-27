package dev.conclavehub

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.coerceIn
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

private data class ChatOverlay(val kind: String, val channel: Channel)
private data class SelectedMessage(val message: Message, val action: MessageAction)
private data class ChatConfirmation(val title: String, val text: String, val button: String, val perform: suspend () -> Unit)

internal fun mergeMessages(current: List<Message>, incoming: List<Message>, retainNewer: Boolean): List<Message> {
    val loaded = incoming.associateBy { it.id }
    val existing = current.associateBy { it.id }
    val ids = (existing.keys + loaded.keys)
    return ids.map { id ->
        val old = existing[id]
        val next = loaded[id]
        when {
            old == null -> requireNotNull(next)
            next == null -> old
            retainNewer -> next.copy(
                replies = if (old.repliesLastTs > next.repliesLastTs) old.replies else next.replies,
                repliesLastTs = maxOf(old.repliesLastTs, next.repliesLastTs),
                replyAuthors = if (old.repliesLastTs > next.repliesLastTs) old.replyAuthors else next.replyAuthors,
                replyPeople = if (old.repliesLastTs > next.repliesLastTs) old.replyPeople else next.replyPeople,
            ).let {
                if (old.deleted || (old.editedAt > next.editedAt)) old.copy(
                    replies = it.replies, repliesLastTs = it.repliesLastTs, replyAuthors = it.replyAuthors, replyPeople = it.replyPeople,
                ) else it
            }
            else -> next.copy(replies = old.replies, repliesLastTs = old.repliesLastTs, replyAuthors = old.replyAuthors, replyPeople = old.replyPeople)
        }
    }.sortedWith(compareBy<Message> { it.ts }.thenBy { it.id })
}

private fun firstChatLine(text: String): String = text.lineSequence()
    .firstOrNull { it.isNotBlank() && !it.trimStart().startsWith("```") }.orEmpty()
    .replace(Regex("""^\s*(#{1,6}|>|[-*]|\d+\.)\s+"""), "")
    .replace(Regex("[*_`~]"), "").trim()

private fun JSONObject.times(): Map<String, Long> = keys().asSequence().associateWith { optLong(it) }

@Composable
internal fun WorkspaceScreen(api: Api, live: Live, screen: Screen.Space, nav: Nav, desktop: Boolean,
                             account: Account, onWorkspaceChange: () -> Unit, settings: Boolean = false) {
    val channel = screen.channel
    val activeChannel = channel.takeUnless { settings }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val emoji = rememberChatEmoji()
    val talkSpeaker = rememberTalkSpeaker(api)
    val base = "api/workspaces/" + enc(screen.ws.id)
    val path = "$base/channels/" + enc(channel) + "/messages"
    val generation = live.generation
    var ws by remember { mutableStateOf(screen.ws) }
    var channels by remember { mutableStateOf<List<Channel>>(emptyList()) }
    var guest by remember { mutableStateOf(false) }
    var agents by remember { mutableStateOf<List<Agent>>(emptyList()) }
    val customEmojiNames = rememberCustomEmojiNames(api, generation)
    val threadLive = rememberThreadLive(api, nav, live, enabled = account.admin || ws.membersWakeAgents)
    var liveRoom by remember { mutableStateOf<ThreadOrigin?>(null) }
    var pipRoom by remember { mutableStateOf<ThreadOrigin?>(null) }
    var status by remember { mutableStateOf(JSONObject()) }
    var serverPrefs by remember { mutableStateOf<JSONObject?>(null) }
    var sidebarPrefs by remember { mutableStateOf(SidebarPrefs()) }
    val prefWrite = remember { Mutex() }
    val readWrite = remember { Mutex() }
    val draftEdits = remember { mutableStateMapOf<String, String>() }
    var lastTs by remember { mutableStateOf(emptyMap<String, Long>()) }
    var marks by remember { mutableStateOf(emptyMap<String, Long>()) }
    val counts = remember { mutableStateMapOf<String, Int>() }
    var seenRead by remember(channel, settings) { mutableStateOf<Long?>(null) }
    var manualUnread by remember(channel, settings) { mutableStateOf(false) }
    var onLatest by remember(channel, settings) { mutableStateOf(true) }
    var threadId by remember(channel, screen.thread, screen.message, settings) { mutableStateOf(screen.thread) }
    var replyTarget by remember(channel, screen.thread, screen.message) { mutableStateOf(screen.message.takeIf { screen.thread != null }) }
    var threadWide by remember(channel, settings) { mutableStateOf(false) }
    var alsoSend by remember(channel, threadId) { mutableStateOf(false) }
    var drawer by remember(settings) { mutableStateOf(false) }
    var sidebarWidth by remember { mutableStateOf(api.deviceInt("sidebarWidth").dp) }
    var threadWidth by remember { mutableStateOf(api.deviceInt("threadWidth").dp) }
    var error by remember(channel) { mutableStateOf<String?>(null) }
    var notice by remember(channel) { mutableStateOf<String?>(null) }
    var messages by remember(channel, settings) { mutableStateOf<List<Message>>(emptyList()) }
    var replies by remember(channel, threadId) { mutableStateOf<List<Message>>(emptyList()) }
    var pins by remember(channel) { mutableStateOf<List<Message>>(emptyList()) }
    var more by remember(channel, settings) { mutableStateOf(false) }
    var loaded by remember(channel, settings) { mutableStateOf(false) }
    var paging by remember(channel) { mutableStateOf(false) }
    var jumpTarget by remember(channel, screen.message, screen.thread) { mutableStateOf(screen.message.takeIf { screen.thread == null }) }
    var fileViewer by remember { mutableStateOf<FileSelection?>(null) }
    var switcher by remember { mutableStateOf(false) }
    var searchText by remember { mutableStateOf("") }
    var threads by remember { mutableStateOf<List<ThreadEntry>?>(null) }
    var threadRefresh by remember { mutableIntStateOf(0) }
    var threadTimer by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    var pinIndex by remember(channel) { mutableIntStateOf(0) }
    var fileToSave by remember { mutableStateOf<Attachment?>(null) }
    var panel by remember(channel, settings) { mutableStateOf<ChatOverlay?>(null) }
    var browse by remember { mutableStateOf(false) }
    var input by remember { mutableStateOf<ChatInput?>(null) }
    var confirm by remember { mutableStateOf<ChatConfirmation?>(null) }
    var moveTo by remember { mutableStateOf<Channel?>(null) }
    var notify by remember { mutableStateOf<Channel?>(null) }
    var selected by remember(channel) { mutableStateOf<SelectedMessage?>(null) }
    var titleMenu by remember(channel) { mutableStateOf(false) }
    var taskWorker by remember(threadId) { mutableStateOf<String?>(null) }

    fun fail(cause: String) { error = cause }
    fun request(block: suspend () -> Unit) {
        error = null
        scope.launch { apiAttempt(nav, ::fail, block) }
    }
    val saveFile = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val file = fileToSave
        fileToSave = null
        if (uri != null && file != null) request {
            api.download(file.endpoint(ws.id)) {
                context.contentResolver.openOutputStream(uri) ?: throw java.io.IOException("Could not open the destination.")
            }
            notice = "Downloaded " + file.name
        }
    }
    fun download(file: Attachment) {
        fileToSave = file
        saveFile.launch(file.name)
    }
    fun updatePrefs(key: String, value: JSONObject) {
        serverPrefs = JSONObject(serverPrefs?.toString() ?: "{}").put(key, value)
    }
    fun updateWorkspacePrefs(key: String, value: Any) {
        val all = JSONObject(serverPrefs?.optJSONObject(key)?.toString() ?: "{}").put(ws.id, value)
        updatePrefs(key, all)
    }
    suspend fun refreshChannels() {
        val data = api.get("$base/channels")
        val obj = JSONObject(data)
        guest = obj.optBoolean("guest")
        channels = Parse.channels(data)
        val times = obj.optJSONObject("lastTs")?.times().orEmpty()
        lastTs = (lastTs.keys + times.keys).associateWith { maxOf(lastTs[it] ?: 0L, times[it] ?: 0L) }
    }
    suspend fun refreshPins() {
        pins = JSONArray(api.get("$base/channels/" + enc(channel) + "/pins")).objects(Parse::message)
    }
    suspend fun read(id: String, at: Long, unread: Boolean = false) {
        readWrite.withLock {
            if (!unread && at <= (marks[id] ?: 0L)) return@withLock
            val body = json("channel" to id, "ts" to at)
            if (unread) body.put("unread", true)
            val result = JSONObject(api.put("$base/reads", body))
            marks = marks + (id to result.optLong(id, if (unread) at - 1L else at))
        }
    }
    suspend fun saveSidebar(next: SidebarPrefs) {
        check(serverPrefs != null) { "Loading…" }
        prefWrite.withLock {
            val result = JSONObject(api.put("api/me/sidebar", json("ws" to ws.id, "sidebar" to next.jsonValue())))
            sidebarPrefs = SidebarPrefs.parse(result)
            updateWorkspacePrefs("sidebar", result)
            api.notifyRevision++
        }
    }
    fun go(id: String) {
        drawer = false
        if (settings && id == channel) nav.pop()
        else if (id != channel || settings) nav.push(Screen.Space(ws, id))
        else panel = null
    }
    fun openChatLink(url: String): Boolean {
        if (url.startsWith("~")) {
            val linked = channels.firstOrNull { it.id == url.drop(1) && it.agentId == null } ?: return false
            go(linked.id)
            return true
        }
        val prefix = api.baseUrl + "/w/"
        if (!url.startsWith(prefix)) return false
        val parts = url.removePrefix(prefix).substringBefore('?').substringBefore('#').trimEnd('/').split('/')
        if (parts.size != 3 || parts[0] != enc(ws.id) || parts[1] != "c") return false
        val destination = channels.find { enc(it.id) == parts[2] } ?: return false
        val message = android.net.Uri.parse(url).getQueryParameter("m")
        if (destination.id == channel && !settings) {
            threadId = null
            panel = null
            jumpTarget = message
        } else nav.push(Screen.Space(ws, destination.id, message))
        return true
    }
    fun goSettings() {
        drawer = false
        if (!settings) nav.push(Screen.WorkspaceSettings(ws, channel))
    }
    fun openPanel(kind: String, ch: Channel) { drawer = false; threadId = null; threadWide = false; panel = ChatOverlay(kind, ch) }
    fun jump(id: String, message: String?, thread: String?) {
        drawer = false
        panel = null
        if (id == channel && !settings) {
            threadId = thread
            threadWide = false
            replyTarget = message.takeIf { thread != null }
            jumpTarget = message.takeIf { thread == null }
        } else nav.push(Screen.Space(ws, id, message, thread))
    }
    var roomChat by remember { mutableStateOf(false) }
    fun watchLive(origin: ThreadOrigin) {
        roomChat = false
        liveRoom = origin
        pipRoom = null
        if (origin.channel == channel && !settings) {
            threadId = origin.thread
            threadWide = desktop
            panel = null
        } else {
            nav.push(Screen.Space(ws, origin.channel, null, origin.thread))
        }
    }
    fun closeThread() {
        val activeRoom = liveRoom
        if (activeRoom != null && activeRoom.channel == channel && activeRoom.thread == threadId) {
            if (threadLive[activeRoom.key]?.live == true) pipRoom = activeRoom
            liveRoom = null
        }
        threadId = null
        threadWide = false
    }
    fun openThread(m: Message) {
        val activeRoom = liveRoom
        if (activeRoom != null && (activeRoom.channel != m.channel || activeRoom.thread != m.id)) {
            if (threadLive[activeRoom.key]?.live == true) pipRoom = activeRoom
            liveRoom = null
        }
        jump(m.channel, null, m.id)
    }
    fun openFile(rows: List<Message>, message: Message, file: Attachment) {
        fileViewer = selectFile(rows.distinctBy { it.id }, message, file)
    }
    fun openAttachment(rows: List<Message>, message: Message, file: Attachment) {
        if (file.image || file.name.substringAfterLast('.').lowercase() in textExtensions) openFile(rows, message, file)
        else download(file)
    }
    fun search(text: String = "") {
        searchText = text
        openPanel("Search", Channel(channel, "", "", null))
    }
    fun workspaceAction(action: String) {
        when (action) {
            "Search" -> search()
            "Jump to" -> switcher = true
            else -> openPanel(action, Channel(channel, "", "", null))
        }
    }
    suspend fun markThreads(entries: Map<String, Long>) {
        if (entries.isEmpty()) return
        api.put("$base/threads/read", json("roots" to JSONObject(entries)))
        threads = threads?.map { if ((entries[it.root.id] ?: 0L) >= it.root.repliesLastTs) it.copy(unread = 0, mentioned = false) else it }
        threadRefresh++
    }
    suspend fun slash(text: String): Boolean {
        val match = chatCommand.matchEntire(text) ?: return false
        val (command, rest) = match.destructured
        when (command) {
            "help" -> notice = slashHelp.joinToString(" · ") { (usage, hint) -> "$usage: $hint" }
            "search" -> search(rest.trim().take(200))
            "stop" -> if (!account.admin) notice = "Only an admin can use /stop." else confirm = ChatConfirmation("Emergency stop", "Emergency stop: stop every agent now?", "STOP") {
                api.post("api/agents/estop", json("on" to true, "reason" to "chat /stop"))
                api.estopRevision++
                notice = "Every agent is stopped. Resume from the STOP button."
            }
            "goal", "learn" -> if (!account.admin) notice = "Only an admin can use /$command." else {
                val args = Regex("""^@?([\w-]+)\s+([\s\S]+)$""").matchEntire(rest)
                val who = args?.groupValues?.get(1)
                val agent = agents.find { it.id.equals(who, true) || it.name.equals(who, true) }
                if (agent == null || args == null) notice = "Write /$command @agent and then the text."
                else {
                    val arg = args.groupValues[2].trim()
                    val endpoint = "api/agents/" + enc(agent.id)
                    if (command == "goal") api.post("$endpoint/sessions", json("caseName" to ws.caseName, "goal" to arg))
                    else api.post("$endpoint/learn", json("text" to arg))
                    notice = if (command == "goal") "${agent.name} got the goal." else "${agent.name} is learning it."
                }
            }
            else -> notice = "Unknown command /$command. Type /help."
        }
        return true
    }
    fun toggleFavorite(ch: Channel) {
        request {
            val sb = sidebarPrefs
            saveSidebar(if (ch.id in sb.favs) sb.copy(favs = sb.favs - ch.id)
                else sb.copy(favs = sb.favs + ch.id, left = sb.left - ch.id))
        }
    }
    fun copy(value: String, label: String) { copyText(context, value); notice = label }
    suspend fun patchChannel(ch: Channel, body: JSONObject) {
        val list = api.patch("$base/channels/" + enc(ch.id), body)
        val parsed = Parse.channels(json("channels" to JSONArray(list)).toString())
        channels = parsed + channels.filter { it.agentId != null }
        val current = panel
        if (current?.channel?.id == ch.id) parsed.find { it.id == ch.id }?.let { panel = current.copy(channel = it) }
    }
    fun setArchive(ch: Channel) {
        val perform: suspend () -> Unit = {
            patchChannel(ch, json("archived" to !ch.archived))
            notice = if (ch.archived) ch.label + " is back" else ch.label + " is archived"
        }
        if (ch.archived) request(perform)
        else confirm = ChatConfirmation("Archive channel",
            "Archive " + ch.label + "? It becomes read-only and leaves everyone's sidebar. You can unarchive it from Browse channels.",
            "Archive channel", perform)
    }
    fun channelAction(ch: Channel, action: ChannelAction) {
        when (action) {
            ChannelAction.Read -> request { read(ch.id, lastTs[ch.id] ?: System.currentTimeMillis()) }
            ChannelAction.Favorite -> toggleFavorite(ch)
            ChannelAction.Mute -> request { saveSidebar(sidebarPrefs.copy(muted = sidebarPrefs.muted.toggle(ch.id))) }
            ChannelAction.Move -> moveTo = ch
            ChannelAction.Link -> copy(channelLink(api, ws.id, ch.id), "Link copied")
            ChannelAction.Info -> openPanel("Info", ch)
            ChannelAction.Rename -> input = ChatInput("Rename " + ch.label, "Display name", ch.label.removePrefix("#"),
                hint = "Links and ~" + ch.id + " keep working.", allowEmpty = true) { name ->
                patchChannel(ch, json("name" to if (name == ch.id) "" else name))
            }
            ChannelAction.Topic -> input = ChatInput("Topic of " + ch.label, "Topic", ch.topic, max = 200,
                hint = "Markdown and links work. Leave empty to remove it.", allowEmpty = true) {
                patchChannel(ch, json("topic" to it))
            }
            ChannelAction.ReadOnly -> request {
                patchChannel(ch, json("readOnly" to !ch.readOnly))
                notice = if (ch.readOnly) ch.label + " is open for posting" else ch.label + " is now read-only"
            }
            ChannelAction.Notify -> notify = ch
            ChannelAction.Leave -> confirm = ChatConfirmation("Leave channel", "Leave " + ch.label + "?", "Leave channel") {
                saveSidebar(sidebarPrefs.copy(left = (sidebarPrefs.left + ch.id).distinct(), favs = sidebarPrefs.favs - ch.id))
                notice = "You left " + ch.label + ". Find it again in Browse channels."
                if (ch.id == activeChannel) nav.replace(Screen.Space(ws))
            }
            ChannelAction.Archive -> setArchive(ch)
        }
    }
    fun addChannel() {
        input = ChatInput("New channel", "New channel name", max = 40, hint = "design", button = "Add") { entered ->
            val id = entered.lowercase()
            val data = api.post("$base/channels", json("id" to id))
            channels = Parse.channels(json("channels" to JSONArray(data)).toString()) + channels.filter { it.agentId != null }
            go(id)
        }
    }

    fun applyMessage(m: Message, touched: Boolean = true) {
        if (m.thread == null && m.ts > (lastTs[m.channel] ?: 0L)) lastTs = lastTs + (m.channel to m.ts)
        if (m.channel != channel || settings) return
        val previousPin = pins.any { it.id == m.id }
        if (m.pinned || previousPin) {
            pins = (pins.filterNot { it.id == m.id } + listOfNotNull(m.takeIf { it.pinned && !it.deleted })).sortedByDescending { it.ts }
        }
        val root = threadId
        if (m.thread == null) {
            messages = mergeMessages(messages, listOf(m), retainNewer = false)
            if (m.id == root && replies.any { it.id == m.id }) replies = mergeMessages(replies, listOf(m), retainNewer = false)
        } else {
            if (root == m.thread) replies = mergeMessages(replies, listOf(m), retainNewer = false)
            if (touched) messages = messages.map { item ->
                if (item.id != m.thread || item.repliesLastTs >= m.ts) item
                else item.copy(replies = item.replies + 1, repliesLastTs = m.ts,
                    replyAuthors = if (m.authorKind == "human") (item.replyAuthors + m.authorId).distinct() else item.replyAuthors,
                    replyPeople = (item.replyPeople + ChatAuthor(m.authorId, m.authorName, m.authorKind)).distinctBy { it.kind to it.id }.take(5))
            }
        }
    }

    suspend fun changeMessage(m: Message, operation: String, value: JSONObject = JSONObject()) {
        val endpoint = "$base/channels/" + enc(m.channel) + "/messages/" + enc(m.id)
        val result = when (operation) {
            "delete" -> api.delete(endpoint)
            "patch" -> api.patch(endpoint, value)
            else -> api.post("$endpoint/$operation", value)
        }
        applyMessage(Parse.message(JSONObject(result)), touched = false)
    }

    fun messageAction(m: Message, action: MessageAction, value: String?) {
        when (action) {
            MessageAction.React -> if (value == null) selected = SelectedMessage(m, action) else request {
                changeMessage(m, "reactions", json("emoji" to value))
                noteReaction(context, value)
            }
            MessageAction.Follow -> request {
                val updated = JSONObject(api.put("api/me/follows", json("ws" to ws.id, "thread" to m.id, "follow" to value.toBoolean())))
                updateWorkspacePrefs("follows", updated)
                threadRefresh++
                notice = if (value.toBoolean()) "Following the thread: replies show in Activity" else "Not following the thread"
            }
            MessageAction.Unread -> request {
                manualUnread = true
                read(m.channel, m.ts, unread = true)
                seenRead = m.ts - 1L
                notice = "Marked as unread"
            }
            MessageAction.CopyText -> copy(m.text, "Text copied")
            MessageAction.CopyLink -> copy(channelLink(api, ws.id, m.channel) + "?m=" + enc(m.thread ?: m.id), "Link copied")
            MessageAction.Pin -> request {
                changeMessage(m, "patch", json("pinned" to !m.pinned))
                notice = if (m.pinned) "Unpinned" else "Pinned to the channel"
            }
            MessageAction.Save -> request {
                prefWrite.withLock {
                    val before = serverPrefs?.optJSONObject("saved")?.optJSONArray(ws.id).objects { it }
                    val remove = before.any { it.optString("id") == m.id }
                    val after = if (remove) before.filterNot { it.optString("id") == m.id } else (listOf(savedRef(m)) + before).take(200)
                    val result = JSONArray(api.put("api/me/saved", json("ws" to ws.id, "items" to JSONArray(after))))
                    updateWorkspacePrefs("saved", result)
                    notice = if (remove) "Removed from saved" else "Saved"
                }
            }
            MessageAction.Delete -> confirm = ChatConfirmation("Delete message", "Delete this message? This cannot be undone.", "Delete message") {
                changeMessage(m, "delete")
            }
            MessageAction.Ack -> request { changeMessage(m, "ack") }
            MessageAction.Profile -> if (m.authorKind == "agent") {
                openPanel("Info", channels.find { it.agentId == m.authorId }
                    ?: Channel("dm-" + m.authorId, m.authorName, "", m.authorId))
            } else selected = SelectedMessage(m, action)
            else -> selected = SelectedMessage(m, action)
        }
    }

    LaunchedEffect(base, generation) {
        launch { apiAttempt(nav, ::fail) { ws = Parse.workspace(JSONObject(api.get(base))); refreshChannels() } }
        launch {
            apiAttempt(nav, ::fail) {
                agents = Parse.agents(api.get(if (account.admin) "api/agents" else "$base/agents"))
            }
        }
        launch {
            apiAttempt(nav, ::fail) {
                val data = JSONObject(api.get("api/me/prefs"))
                serverPrefs = data
                sidebarPrefs = SidebarPrefs.parse(data.optJSONObject("sidebar")?.optJSONObject(ws.id))
            }
        }
    }
    LaunchedEffect(base, generation) {
        while (true) {
            apiAttempt(nav, {}) { status = JSONObject(api.get("$base/agents/status")) }
            delay(5000)
        }
    }
    LaunchedEffect(path, settings, generation) {
        apiAttempt(nav, ::fail) {
            readWrite.withLock {
                marks = JSONObject(api.get("api/reads")).optJSONObject(ws.id)?.times().orEmpty()
                if (!settings && seenRead == null) seenRead = marks[channel] ?: 0L
            }
            if (settings) return@apiAttempt
            val starting = messages.associateBy { it.id }
            val data = api.get("$path?limit=50")
            val firstLoad = !loaded
            val concurrent = messages.filter { starting[it.id] !== it }
            val fetched = mergeMessages(messages, Parse.messages(data), retainNewer = true)
            messages = mergeMessages(fetched, concurrent, retainNewer = false)
            if (firstLoad) more = JSONObject(data).optBoolean("more")
            loaded = true
        }
        if (!settings) apiAttempt(nav, ::fail) { refreshPins() }
    }
    LaunchedEffect(lastTs, marks, activeChannel) {
        val currentMarks = marks
        lastTs.filter { (id, ts) -> ts > (currentMarks[id] ?: 0L) && id != activeChannel }.forEach { (id, _) ->
            launch {
                apiAttempt(nav, {}) {
                    val rows = Parse.messages(api.get("$base/channels/" + enc(id) + "/messages?limit=50"))
                    counts[id] = rows.count { it.ts > (currentMarks[id] ?: 0L) }
                }
            }
        }
    }
    val newest = messages.lastOrNull()?.ts ?: 0L
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(path, newest, onLatest, seenRead, manualUnread, settings, jumpTarget) {
        if (settings || !onLatest || manualUnread || newest == 0L || seenRead == null || jumpTarget != null) return@LaunchedEffect
        lifecycle.awaitFront()
        apiAttempt(nav, ::fail) { read(channel, newest) }
    }
    LaunchedEffect(threadId, path, generation) {
        val root = threadId ?: return@LaunchedEffect
        apiAttempt(nav, ::fail) {
            val starting = replies.associateBy { it.id }
            val rows = Parse.messages(api.get("$path?thread=" + enc(root)))
            val concurrent = replies.filter { starting[it.id] !== it }
            val fetched = mergeMessages(replies, rows, retainNewer = true)
            replies = mergeMessages(fetched, concurrent, retainNewer = false)
            val task = rows.firstOrNull { it.id == root }?.taskId
            if (task != null) taskWorker = JSONObject(api.get("api/tasks/" + enc(task))).str("to")
        }
    }
    val latestReply = replies.lastOrNull { it.thread != null }?.ts
    LaunchedEffect(threadId, latestReply) {
        val root = threadId ?: return@LaunchedEffect
        val at = latestReply ?: return@LaunchedEffect
        lifecycle.awaitFront()
        apiAttempt(nav, {}) { markThreads(mapOf(root to at)) }
    }

    LaunchedEffect(base, generation, threadRefresh) {
        apiAttempt(nav, ::fail) { threads = parseThreads(api.get("$base/threads")) }
    }

    val latestEvent by rememberUpdatedState<(String, JSONObject) -> Unit> { name, event ->
        when (name) {
            "chat:message" -> if (event.optString("workspace") == ws.id) {
                event.optJSONObject("message")?.let { o ->
                    runCatching { Parse.message(o) }.getOrNull()?.let { m ->
                        if (channels.none { it.id == m.channel }) request { refreshChannels() }
                        applyMessage(m)
                        if (m.channel == channel && m.thread == null && m.authorKind == "agent") {
                            talkSpeaker.speak(m.text, m.id)
                        }
                        threadTimer?.cancel()
                        threadTimer = scope.launch { delay(1500); threadRefresh++ }
                    }
                }
            }
            "chat:read" -> if (event.optString("workspace") == ws.id && event.optString("user") == account.username) {
                marks = marks + (event.optString("channel") to event.optLong("ts"))
            }
            else -> Unit
        }
    }
    LaunchedEffect(live, base) {
        live.events.collect { (name, event) -> latestEvent(name, event) }
    }
    LaunchedEffect(notice) {
        if (notice != null) { delay(4000); notice = null }
    }
    LaunchedEffect(ws.id, settings) {
        if (!settings) api.saveDeviceLong("opened:" + ws.id, System.currentTimeMillis())
    }

    fun older() {
        val first = messages.firstOrNull() ?: return
        if (!more || paging) return
        paging = true
        scope.launch {
            apiAttempt(nav, ::fail) {
                val data = api.get("$path?limit=50&before=" + first.ts)
                val previous = messages.size
                messages = mergeMessages(messages, Parse.messages(data), retainNewer = true)
                more = JSONObject(data).optBoolean("more") && messages.size > previous
            }
            paging = false
        }
    }

    val unread = lastTs.filter { (id, ts) -> ts > (marks[id] ?: 0L) }.mapValues { (id, _) -> (counts[id] ?: 1).coerceAtLeast(1) }
    val handleKey by rememberUpdatedState<(KeyEvent) -> Boolean> { event ->
        val key = event.keyCode
        when {
            key == KeyEvent.KEYCODE_ESCAPE && drawer -> { drawer = false; true }
            key == KeyEvent.KEYCODE_ESCAPE && threadId != null -> { closeThread(); true }
            key == KeyEvent.KEYCODE_ESCAPE && panel != null -> { panel = null; true }
            (event.isCtrlPressed || event.isMetaPressed) && key == KeyEvent.KEYCODE_K -> { switcher = true; true }
            (event.isCtrlPressed || event.isMetaPressed) && event.isShiftPressed && key == KeyEvent.KEYCODE_F -> { search(); true }
            (event.isCtrlPressed || event.isMetaPressed) && event.isShiftPressed && key == KeyEvent.KEYCODE_M -> { workspaceAction("Recent mentions"); true }
            event.isAltPressed && !event.isCtrlPressed &&
                (key == KeyEvent.KEYCODE_DPAD_UP || key == KeyEvent.KEYCODE_DPAD_DOWN) -> {
                val ids = channels.filter { !it.archived && it.id !in sidebarPrefs.left }.map { it.id }
                val current = ids.indexOfFirst { it == activeChannel }.let {
                    if (it < 0 && key == KeyEvent.KEYCODE_DPAD_UP) 0 else it
                }
                val direction = if (key == KeyEvent.KEYCODE_DPAD_UP) -1 else 1
                for (step in 1..(if (activeChannel !in ids) ids.size else ids.lastIndex)) {
                    val id = ids[Math.floorMod(current + direction * step, ids.size)]
                    if (!event.isShiftPressed || (id in unread && id !in sidebarPrefs.muted)) { go(id); break }
                }
                true
            }
            else -> false
        }
    }
    val shellAction by rememberUpdatedState<(String) -> Unit>(::workspaceAction)
    DisposableEffect(nav) {
        nav.workspaceKeys = { handleKey(it) }
        nav.workspaceAction = { action -> shellAction(action) }
        onDispose { nav.workspaceKeys = null; nav.workspaceAction = null }
    }
    BackHandler(drawer || threadId != null || panel != null) {
        when {
            drawer -> drawer = false
            threadId != null -> closeThread()
            else -> panel = null
        }
    }
    val savedRows = serverPrefs?.optJSONObject("saved")?.optJSONArray(ws.id).objects(Parse::message)
    val saved = savedRows.map { it.id }.toSet()
    val follows = serverPrefs?.optJSONObject("follows")?.optJSONObject(ws.id)
    val serverDrafts = serverPrefs?.optJSONObject("drafts")
    fun draft(key: String): String? = draftEdits[key] ?: serverDrafts?.optJSONObject(key)?.str("text")
    val drafts = channels.filter { ch ->
        val key = ws.id + ":" + ch.id
        !(api.deviceText("draft:" + account.username + ":" + key) ?: draft(key)).isNullOrBlank()
    }.map { it.id }.toSet()
    val draftPrefix = ws.id + ":"
    val draftRows = (draftEdits.keys + serverDrafts?.keys()?.asSequence()?.toList().orEmpty() +
        api.deviceKeys("draft:${account.username}:$draftPrefix").map { draftPrefix + it })
        .filter { it.startsWith(draftPrefix) }.distinct()
        .sortedByDescending { serverDrafts?.optJSONObject(it)?.optLong("at") ?: Long.MAX_VALUE }
        .mapNotNull { key ->
            (api.deviceText("draft:${account.username}:$key") ?: draft(key))
                ?.takeIf { it.isNotBlank() }?.let { key.removePrefix(draftPrefix) to it }
        }
    val onDraft: (String, String) -> Unit = { key, text -> draftEdits[key] = text }
    val ch = channels.firstOrNull { it.id == channel } ?: Channel(channel, "#$channel", "", null)
    val dm = ch.agentId != null

    val mentionNames = remember(agents, account) {
        val mine = listOfNotNull(account.username, account.displayName).map { it.lowercase() }.toSet() + broadcastNames
        Mentions(agents.flatMap { listOf(it.id.lowercase(), it.name.lowercase()) }.toSet() + mine, mine)
    }
    val sidebar: @Composable (Modifier) -> Unit = { mod ->
        ChatSidebar(api, ws, agents, channels, activeChannel, unread, lastTs, sidebarPrefs, drafts, status, mod,
            onChannel = { id ->
                val activeRoom = liveRoom
                if (activeRoom != null && activeRoom.channel != id && threadLive[activeRoom.key]?.live == true) {
                    pipRoom = activeRoom
                    liveRoom = null
                }
                go(id)
            }, admin = account.admin,
            guest = guest, onSettings = ::goSettings,
            onNewChannel = ::addChannel, onBrowse = { browse = true }, update = { next -> request { saveSidebar(next) } },
            onAction = ::channelAction, ask = { input = it }, save = ::saveSidebar,
            threadUnread = threads.orEmpty().count { it.unread > 0 }, saved = savedRows.size, openPanel = ::workspaceAction)
    }
    val openAgentFromLive: (String) -> Unit = { id ->
        val dmChannel = channels.find { it.agentId == id } ?: Channel("dm-$id", agents.find { it.id == id }?.name ?: id, "", id)
        if (account.admin) openPanel("Info", dmChannel)
    }
    val chat: @Composable (Modifier, Boolean) -> Unit = { mod, compact ->
        Column(mod) {
            Row(Modifier.fillMaxWidth().heightIn(min = 61.dp).padding(start = 14.dp, end = 16.dp),
                verticalAlignment = Alignment.CenterVertically) {
                if (compact) ShellIcon("Channels", MENU_ICON) { drawer = true }
                Box {
                    QuietButton({ titleMenu = true }, contentPadding = PaddingValues(horizontal = 6.dp)) {
                        if (!dm) WebIcon(channelIcon(ch), Web.text, Modifier.padding(end = 4.dp).size(16.dp))
                        Text(ch.label.removePrefix("#"), color = Web.text, style = webHead(16, 22), maxLines = 1)
                        WebIcon("M6 9l6 6 6-6", Web.muted, Modifier.padding(start = 4.dp).size(14.dp))
                    }
                    WebMenu(titleMenu, { titleMenu = false }) {
                        ChannelMenu(ch, sidebarPrefs, ch.id in unread, { titleMenu = false }, admin = account.admin, guest = guest) { channelAction(ch, it) }
                    }
                }
                val favorited = ch.id in sidebarPrefs.favs
                GlyphButton(if (favorited) "★" else "☆", if (favorited) "Remove from favorites" else "Add to favorites",
                    color = if (favorited) Web.brandInk else Web.muted) { toggleFavorite(ch) }
                Spacer(Modifier.padding(horizontal = 6.dp).width(1.dp).height(17.dp).background(Web.border))
                Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                    when {
                        ch.archived -> Meta("Archived")
                        ch.readOnly -> Meta("Read-only" + if (ch.topic.isNotBlank()) " · ${ch.topic}" else "")
                        dm -> Meta(agentPresence(status, ch.agentId))
                        ch.topic.isNotBlank() -> ProvideTextStyle(MaterialTheme.typography.labelMedium.copy(color = Web.muted)) {
                            ChatInline(ch.topic)
                        }
                        !guest -> QuietButton({ channelAction(ch, ChannelAction.Topic) }) { Text("Add a topic") }
                        else -> Unit
                    }
                }
                if (!dm) {
                    val room = threadLive.values.filter { it.live && it.key.startsWith("${ws.id}:$channel:") }.maxByOrNull { it.startedAt }
                    WatchButton(room, compact) { room?.let { watchLive(ThreadOrigin(ws.id, channel, it.key.substringAfterLast(':'))) } }
                }
                if (dm) QuietButton({ openPanel("Info", ch) }) { Text("About " + ch.label) }
                else if (account.admin) {
                    QuietButton(::goSettings, Modifier.semantics { contentDescription = "Team · " + ws.agents.size }) {
                        WebIcon(Destination.Agents.icon, Web.muted, Modifier.size(16.dp))
                        Text(ws.agents.size.toString(), Modifier.padding(start = 4.dp), color = Web.muted,
                            style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            HorizontalDivider(color = Web.border)
            val pinsTab = if (pins.isEmpty()) "Pins" else "Pins (${pins.size})"
            val tabs = listOf("Messages", "Files", pinsTab)
            val tab = when (panel?.kind) {
                "Files and links" -> "Files"
                "Pins" -> pinsTab
                else -> "Messages"
            }
            Column(Modifier.padding(horizontal = 16.dp)) {
                WorkTabs(tabs, tab, webText(13, FontWeight.SemiBold)) {
                    when (it) {
                        "Messages" -> { panel = null; threadId = null }
                        pinsTab -> openPanel("Pins", ch)
                        else -> openPanel("Files and links", ch)
                    }
                }
            }
            val activePin = pinIndex % pins.size.coerceAtLeast(1)
            pins.getOrNull(activePin)?.let { pin ->
                Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(start = 16.dp, end = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f).clickable {
                        jump(pin.channel, pin.id, pin.thread)
                        pinIndex = (pinIndex + 1) % pins.size
                    }.padding(horizontal = 6.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("📌")
                        Column {
                            val title = if (pins.size == 1) "Pinned message" else "Pinned message ${activePin + 1} of ${pins.size}"
                            Text(title, color = Web.accent, style = webText(12, FontWeight.Bold))
                            Text(androidx.compose.ui.text.buildAnnotatedString {
                                pushStyle(androidx.compose.ui.text.SpanStyle(fontWeight = FontWeight.Bold))
                                append(pin.authorName + ":")
                                pop()
                                append(" " + firstChatLine(pin.text).ifBlank { pin.files.firstOrNull()?.name ?: "…" })
                            }, style = MaterialTheme.typography.bodySmall, maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        }
                    }
                    GlyphButton("☰", "All pinned messages (${pins.size})", color = Web.muted) { openPanel("Pins", ch) }
                }
                HorizontalDivider(color = Web.border)
            }
            error?.let { ErrorBanner(it) }
            notice?.let { Text(it, Modifier.padding(horizontal = 12.dp), color = Web.muted) }
            if (account.admin) DecisionGatesBanner(api, nav, live)
            key(channel) {
                ChatTimeline(api, ws.id, agents, messages, Modifier.weight(1f), more, seenRead ?: 0L, account.username, account.admin,
                    saved, follows, onOlder = ::older, onThread = ::openThread, jumpTo = jumpTarget.takeIf { loaded },
                    onJumped = { jumpTarget = null }, onAtLatest = { onLatest = it }, intro = {
                        when {
                            loaded -> ChannelIntro(ws, ch, account.admin, guest, ::goSettings) { channelAction(ch, it) }
                            error == null -> Text("Loading…", Modifier.padding(16.dp), color = Web.muted)
                            else -> Unit
                        }
                    }, onFile = { m, f -> openAttachment(messages + replies, m, f) },
                    collapseImages = api.deviceInt("collapseImages") == 1,
                    threadBadges = threads.orEmpty().associateBy { it.root.id },
                    liveCard = { m ->
                        threadLive[threadKey(ws.id, m.channel, m.id)]?.let { summary ->
                            ThreadLiveCard(api, nav, summary, agents, onAgent = openAgentFromLive,
                                onWatch = { watchLive(ThreadOrigin(ws.id, m.channel, m.id)) })
                        }
                    }, action = ::messageAction)
                if (ch.archived) {
                    Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("You are viewing an archived channel. New messages cannot be posted.", Modifier.weight(1f), color = Web.muted)
                        if (account.admin) QuietButton({ setArchive(ch) }) { Text("Unarchive") }
                    }
                } else if (ch.readOnly && !account.admin) {
                    Text("This channel is read-only. Only admins can post here.",
                        Modifier.padding(horizontal = 20.dp, vertical = 12.dp), color = Web.muted)
                } else {
                    val placeholder = when {
                        dm -> "Message " + ch.label
                        ch.readOnly -> "Announce in ${ch.label} (agents read, never reply)"
                        !account.admin && (guest || !ws.membersWakeAgents) -> "Message ${ch.label} (agents answer only admins here)"
                        else -> "Message " + ch.label
                    }
                    ChatComposer(api, nav, account.username, ws.id, channel, null, placeholder,
                        draft(ws.id + ":" + channel), agents, channels, enabled = loaded,
                        talkMode = talkSpeaker.enabled, onToggleTalkMode = { talkSpeaker.toggle() },
                        onDraft = onDraft, onCommand = ::slash) {
                        applyMessage(Parse.message(it))
                        manualUnread = false
                    }
                }
            }
        }
    }
    // Wide screens show the thread beside the Live Room, as the web does; others switch between the two.
    val threadBeside = LocalConfiguration.current.screenWidthDp > ROOM_BESIDE
    val threadPane: @Composable (Modifier, String, Boolean) -> Unit = { outer, rootId, canWiden -> Row(outer) {
        val room = liveRoom?.takeIf { it.workspace == ws.id && it.channel == channel && it.thread == rootId }
        val live0 = room?.let { threadLive[it.key] }
        val inRoom = room != null && live0 != null
        if (room != null && live0 != null && (threadBeside || !roomChat)) {
            val root = messages.find { it.id == rootId } ?: replies.find { it.id == rootId }
            Box(Modifier.weight(1f).fillMaxHeight()) {
                ThreadLiveRoom(api, nav, live, room, live0, agents, channelLink(api, ws.id, channel) + "?m=" + enc(rootId),
                    title = firstChatLine(root?.text.orEmpty()).ifBlank { ch.label }, workspace = ws.name, me = account,
                    turns = replies.filter { it.id != rootId && !it.deleted && it.text.isNotBlank() }, speaker = talkSpeaker,
                    threadOpen = roomChat, onThread = { roomChat = it }, onClose = {
                        if (live0.live) pipRoom = room
                        liveRoom = null
                    })
            }
        }
        if (!inRoom || roomChat) Column((if (inRoom && threadBeside) Modifier.width(380.dp) else Modifier.weight(1f)).fillMaxHeight().background(Web.surface)) {
            Bar("Thread", ch.label, null) {
                if (inRoom && !threadBeside) QuietButton({ roomChat = false }) { Text("Live Room") }
                if (canWiden && !inRoom) PanelWidthButton(threadWide) { threadWide = !threadWide }
                ShellIcon("Close Thread", CLOSE_ICON) { if (inRoom && threadBeside) roomChat = false else closeThread() }
            }
            key(rootId) {
                val root = messages.find { it.id == rootId } ?: replies.find { it.id == rootId }
                val list = listOfNotNull(root) + replies.filterNot { it.id == rootId }
                val origin = ThreadOrigin(ws.id, channel, rootId)
                val summary = threadLive[origin.key]
                val watchingThisRoom = liveRoom == origin && summary != null
                if (!dm && !ch.archived && root != null && (account.admin || (ws.membersWakeAgents && !guest))) {
                    ThreadDiscussBar(api, nav, ws, channel, rootId, root.text, agents, list.size)
                }
                ChatTimeline(api, ws.id, agents, list, Modifier.weight(1f), user = account.username, admin = account.admin,
                    saved = saved, follows = follows, jumpTo = replyTarget.takeIf { replies.isNotEmpty() },
                    onJumped = { replyTarget = null }, onFile = { m, f -> openAttachment(messages + list, m, f) },
                    collapseImages = api.deviceInt("collapseImages") == 1,
                    liveCard = if (watchingThisRoom) null else ({ m ->
                        threadLive[threadKey(ws.id, m.channel, m.id)]?.let { s ->
                            ThreadLiveCard(api, nav, s, agents, onAgent = openAgentFromLive,
                                onWatch = { watchLive(ThreadOrigin(ws.id, m.channel, m.id)) })
                        }
                    }), action = ::messageAction)
                val hint = if (channel == "tasks") {
                    val worker = taskWorker?.let { id -> agents.find { it.id == id }?.name ?: id } ?: "the worker"
                    "Your reply goes to $worker as an instruction…"
                } else "Reply to thread…"
                if (ch.readOnly && !account.admin) {
                    Text("This channel is read-only. Only admins can post here.",
                        Modifier.padding(horizontal = 20.dp, vertical = 12.dp), color = Web.muted)
                } else if (!ch.archived) ChatComposer(api, nav, account.username, ws.id, channel, rootId, hint,
                    draft(ws.id + ":" + channel + ":" + rootId), agents, channels, enabled = root != null,
                    shortcut = if (dm) null else {
                        { CheckLabel("Also send to " + ch.label, alsoSend) { alsoSend = it } }
                    }, onDraft = onDraft) { result ->
                    val reply = Parse.message(result)
                    applyMessage(reply)
                    if (alsoSend && !dm && root != null) {
                        val quote = "> " + root.authorName + ": " + firstChatLine(root.text).take(120)
                        val sent = api.post(path, json("text" to (quote + "\n\n" + reply.text).take(8000)))
                        applyMessage(Parse.message(JSONObject(sent)))
                    }
                }
            }
        }
    } }

    CompositionLocalProvider(LocalChatLink provides ::openChatLink, LocalCustomEmoji provides CustomEmojiState(api, customEmojiNames),
        LocalMentions provides mentionNames) {
        BoxWithConstraints(Modifier.fillMaxSize().imePadding()) {
            val sidebarMax = maxWidth * .4f
            val side = (sidebarWidth.takeIf { it > 0.dp } ?: 240.dp).coerceIn(180.dp, sidebarMax.coerceAtLeast(180.dp))
            val panelMax = minOf(maxWidth * .55f, maxWidth - side - 246.dp)
            val hasSidePanel = desktop && panelMax >= 280.dp
            val agentPanel = panel?.let { it.kind == "Info" && it.channel.agentId != null } == true
            val defaultPanel = if (agentPanel) (maxWidth * .32f).coerceIn(360.dp, 560.dp) else (maxWidth * .29f).coerceIn(320.dp, 640.dp)
            val panelWidth = (threadWidth.takeIf { it > 0.dp } ?: defaultPanel)
                .coerceIn(280.dp, panelMax.coerceAtLeast(280.dp))
            val root = threadId
            val overlay = panel
            val showThreadFull = root != null && (!hasSidePanel || threadWide)
            val showPanelFull = overlay != null && (!hasSidePanel || (overlay.kind == "Threads" && threadWide))
            val channelPane: @Composable (Modifier, ChatOverlay, (String) -> Unit) -> Unit = { mod, visible, link ->
                ChannelPane(api, nav, ws, visible.kind, visible.channel, agents, status, activeChannel, pins, messages,
                        account.admin, guest, mod, { panel = null }, ::goSettings, { channelAction(visible.channel, it) },
                        { kind -> openPanel(kind, visible.channel) },
                        { agent -> channels.find { it.agentId == agent }?.let { openPanel("Info", it) } },
                        { m -> jump(m.channel, m.id, m.thread) },
                        ::openFile, link, visible.channel.id in sidebarPrefs.muted)
            }
            val pane: @Composable (Modifier, ChatOverlay) -> Unit = { mod, visible ->
                val uri = LocalUriHandler.current
                val link: (String) -> Unit = { if (!openChatLink(it)) openWebUrl(uri, it) }
                when (visible.kind) {
                    "Search" -> WorkspaceSearch(api, nav, ws, account.username, channels, agents, searchText, mod,
                        { panel = null }, { jump(it.channel, it.id, it.thread) }, ::openFile)
                    "Threads", "Workspace files", "Recent mentions", "Saved", "Drafts", "Scheduled" ->
                        WorkspaceListPane(api, nav, ws, visible.kind, mod, channels, agents, threads, savedRows, draftRows, generation,
                            threadWide, if (visible.kind == "Threads" && hasSidePanel) ({ threadWide = !threadWide }) else null,
                            { panel = null }, ::jump, ::openFile, link, { entries ->
                                request { markThreads(entries.associate { it.root.id to it.root.repliesLastTs }) }
                            })
                    else -> {
                        val agentId = visible.channel.agentId.takeIf { visible.kind == "Info" }
                        if (agentId != null) AgentPanel(api, nav, live, ws, agentId, agents, mod) { panel = null }
                        else channelPane(mod, visible, link)
                    }
                }
            }

            val inRoom = (threadBeside || !roomChat) && showThreadFull && liveRoom?.let { it.workspace == ws.id && it.channel == channel && it.thread == threadId && it.key in threadLive } == true
            Row(Modifier.fillMaxSize()) {
                if (desktop && !inRoom) {
                    sidebar(Modifier.width(side).fillMaxHeight())
                    ResizeHandle("Resize the sidebar", side, 180.dp, sidebarMax, fromRight = false, deviceKey = "sidebarWidth", api = api) {
                        sidebarWidth = it
                    }
                }
                val main = Modifier.weight(1f).fillMaxHeight()
                when {
                    settings && !showPanelFull -> Column(main) {
                        if (!desktop) QuietButton({ drawer = true }) { Text("Channels") }
                        error?.let { ErrorBanner(it) }
                        notice?.let { Text(it, Modifier.padding(horizontal = 12.dp), color = Web.muted) }
                        WorkspaceSettingsPage(api, nav, ws, onWorkspaceChange,
                            onLogoChange = { ws = ws.copy(logo = it) }) { onWorkspaceChange(); nav.allWorkspaces() }
                    }
                    !showThreadFull && !showPanelFull -> chat(main, !desktop)
                    else -> Unit
                }
                if (root != null || overlay != null) {
                    val full = showThreadFull || showPanelFull
                    if (!full) {
                        ResizeHandle("Resize the side panel", panelWidth, 280.dp, panelMax, fromRight = true, deviceKey = "threadWidth", api = api) {
                            threadWidth = it
                        }
                    }
                    val mod = if (full) main else Modifier.width(panelWidth).fillMaxHeight()
                    if (root != null) threadPane(mod, root, hasSidePanel) else if (overlay != null) pane(mod, overlay)
                }
            }
            if (!desktop && drawer) {
                Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = .32f)).semantics {
                    contentDescription = "Close Channels"
                }.clickable { drawer = false })
                sidebar(Modifier.width(240.dp).fillMaxHeight())
            }
            val minimized = pipRoom
            val minimizedSummary = minimized?.let { threadLive[it.key] }
            if (minimized != null && minimizedSummary != null && liveRoom != minimized) {
                LiveRoomPip(
                    api, minimizedSummary, agents, "#" + minimized.channel,
                    onReturn = {
                        pipRoom = null
                        liveRoom = minimized
                        if (minimized.channel == channel && !settings) {
                            threadId = minimized.thread
                            threadWide = desktop
                            panel = null
                        } else {
                            nav.push(Screen.Space(ws, minimized.channel, null, minimized.thread))
                        }
                    },
                    onClose = { pipRoom = null },
                    modifier = Modifier.align(Alignment.BottomEnd).padding(end = 16.dp, bottom = 170.dp),
                )
            }
        }
    }

    if (switcher) JumpTo(channels.filterNot { it.archived }, lastTs, unread, { switcher = false }) {
        switcher = false
        go(it)
    }
    fileViewer?.let { FileViewer(api, nav, ws.id, it, agents, { fileViewer = null }, ::download) }
    if (browse) BrowseChannels(channels, channel, sidebarPrefs.left, { browse = false },
        view = { browse = false; go(it.id) }, join = { joined ->
            request {
                saveSidebar(sidebarPrefs.copy(left = sidebarPrefs.left - joined.id))
                browse = false
                go(joined.id)
            }
        }, unarchive = ::setArchive, admin = account.admin)
    input?.let { ChatInputDialog(it, nav) { input = null } }
    confirm?.let { c ->
        ActionDialog(c.title, c.button, nav, { confirm = null }, perform = c.perform) { Text(c.text) }
    }
    moveTo?.let { moving ->
        AlertDialog(onDismissRequest = { moveTo = null }, title = { Text("Move to…") }, text = {
            Column(Modifier.heightIn(max = 300.dp).verticalScroll(rememberScrollState())) {
                val builtIn = if (moving.agentId == null) "channels" to "Channels" else "dms" to "Direct messages"
                (listOf(builtIn, "favorites" to "Favorites") + sidebarPrefs.categories.map { it.id to it.name }).forEach { (id, label) ->
                    QuietButton({
                        moveTo = null
                        request { saveSidebar(sidebarPrefs.moving(moving.id, id)) }
                    }) { Text(label) }
                }
                QuietButton({
                    moveTo = null
                    input = newCategoryInput(sidebarPrefs, moving.id, ::saveSidebar)
                }) { Text("New category…") }
            }
        }, confirmButton = { QuietButton({ moveTo = null }) { Text("Close") } })
    }
    notify?.let { target ->
        val prefs = serverPrefs
        if (prefs != null) ChannelNotifications(api, nav, ws.id, target, prefs.optJSONObject("notify"), { notify = null }) {
            updatePrefs("notify", it)
            api.notifyRevision++
        } else AlertDialog(onDismissRequest = { notify = null }, title = { Text("Notifications for " + target.label) },
            text = { Text(error ?: "Loading…") }, confirmButton = { QuietButton({ notify = null }) { Text("Cancel") } })
    }
    selected?.let { (m, action) ->
        val close = { selected = null }
        key(m.id, action) {
            when (action) {
                MessageAction.React -> EmojiDialog("Add reaction", emoji, close) { close(); messageAction(m, action, it) }
                MessageAction.Edit -> EditMessage(m, nav, close) { changeMessage(m, "patch", json("text" to it)) }
                MessageAction.History -> EditHistory(m, close)
                MessageAction.Profile -> HumanProfile(api, nav, m, close)
                MessageAction.Forward -> ForwardMessage(api, nav, ws, m, channels, close) { to, result ->
                    applyMessage(Parse.message(result))
                    notice = "Forwarded to " + (channels.find { it.id == to }?.label ?: to)
                }
                MessageAction.Remind -> AlertDialog(onDismissRequest = close, title = { Text("Remind me…") }, text = {
                    Column {
                        listOf("30 minutes" to 30L, "1 hour" to 60L, "2 hours" to 120L, "Tomorrow 9:00" to 0L)
                            .forEach { (label, minutes) ->
                                QuietButton({
                                    close()
                                    val due = if (minutes == 0L) tomorrowAtNine().timeInMillis else System.currentTimeMillis() + minutes * 60_000L
                                    request {
                                        api.post("api/me/reminders", json("ws" to ws.id, "channel" to m.channel, "id" to m.id, "due" to due))
                                        notice = "I'll remind you " + java.text.DateFormat.getDateTimeInstance().format(java.util.Date(due)) + " (in Activity)"
                                    }
                                }) { Text(label) }
                            }
                    }
                }, confirmButton = { QuietButton(close) { Text("Cancel") } })
                else -> Unit
            }
        }
    }
}

private fun agentPresence(status: JSONObject, id: String?): String {
    val value = id?.let { status.optJSONObject(it) }
    return when {
        value?.optBoolean("working") == true -> "Working"
        value?.optBoolean("alive") == true -> "Idle"
        else -> "Offline"
    }
}

/** Opens the live work of this channel; off while nothing runs, as on the web. */
@Composable
private fun WatchButton(room: ThreadLiveSummary?, compact: Boolean, click: () -> Unit) {
    val ink = when { room == null -> Web.muted; room.needs -> Web.errorInk; else -> Web.accent }
    WebButton(click, Modifier.semantics(mergeDescendants = true) { contentDescription = if (room?.needs == true) "Watch live, needs your approval" else "Watch live" },
        room != null, ink, Color.Transparent, if (room == null) Color.Transparent else Web.border, Web.rowHeight, PaddingValues(horizontal = 8.dp)) {
        WebIcon("M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6", ink, Modifier.size(16.dp))
        if (!compact) Text("Watch live", Modifier.padding(start = 6.dp), style = webText(13, FontWeight.SemiBold, 18))
        if (room != null) Box(Modifier.padding(start = 6.dp).size(8.dp)
            .background(if (room.needs) Web.alert else Web.ok, androidx.compose.foundation.shape.CircleShape))
    }
}

@Composable
private fun ChannelIntro(ws: Workspace, channel: Channel, admin: Boolean, guest: Boolean, settings: () -> Unit, action: (ChannelAction) -> Unit) {
    val dm = channel.agentId != null
    Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(if (dm) channel.label else "Beginning of " + channel.label, style = MaterialTheme.typography.titleLarge)
        val text = when {
            dm -> "This is your direct message with " + channel.label + ". Anything you write here goes to them."
            channel.id == "tasks" -> "Work agents hand to each other shows up here, one thread per task."
            channel.readOnly -> "Read-only channel. Admins post updates here; agents can read but never reply."
            else -> "Write here to talk to the team. " +
                (if (ws.lead != null) "@Lead gives work to the team; " else "") + "@mention an agent to ask them directly. A message that names nobody wakes no agent."
        }
        Text(text, color = Web.muted)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (dm) OutlineButton({ action(ChannelAction.Info) }) { Text("About " + channel.label) }
            else if (!channel.archived) {
                if (admin) OutlineButton(settings) { Text("Add agents") }
                if (!guest) QuietButton({ action(ChannelAction.Topic) }) { Text(if (channel.topic.isBlank()) "Set a topic" else "Edit topic") }
            }
        }
    }
}

@Composable
private fun ChannelNotifications(api: Api, nav: Nav, ws: String, target: Channel, prefs: JSONObject?, close: () -> Unit,
                                 saved: (JSONObject) -> Unit) {
    val configured = prefs ?: notifyDefaults()
    val key = "$ws:" + target.id
    var level by remember(key) { mutableStateOf(configured.optJSONObject("channels")?.optString(key, "default") ?: "default") }
    val names = notifyLevels
    val default = names[configured.optString("desktop", "mentions")].orEmpty().lowercase()
    ActionDialog("Notifications for " + target.label, "Save", nav, close, perform = {
        val next = JSONObject(configured.toString())
        val channels = next.optJSONObject("channels") ?: JSONObject().also { next.put("channels", it) }
        if (level == "default") channels.remove(key) else channels.put(key, level)
        saved(JSONObject(api.put("api/me/notify", next)))
    }) {
        Text("Notify me about", style = MaterialTheme.typography.titleMedium)
        (listOf("default" to "Default ($default)") + names.toList()).forEach { (id, label) ->
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.clickable { level = id }) {
                RadioButton(level == id, { level = id })
                Text(label)
            }
        }
        Text("A muted channel never notifies. Change the default in Settings → Notifications.", color = Web.muted)
    }
}

@Composable
private fun ChannelPane(api: Api, nav: Nav, ws: Workspace, kind: String, ch: Channel, agents: List<Agent>,
                        status: JSONObject, current: String?, localPins: List<Message>, localMessages: List<Message>,
                        admin: Boolean, guest: Boolean,
                        modifier: Modifier, close: () -> Unit, settings: () -> Unit, action: (ChannelAction) -> Unit,
                        view: (String) -> Unit, member: (String) -> Unit, jump: (Message) -> Unit,
                        openFile: (List<Message>, Message, Attachment) -> Unit, openLink: (String) -> Unit, muted: Boolean) {
    var results by remember(ch.id, kind) { mutableStateOf<List<Message>?>(null) }
    var error by remember(ch.id, kind) { mutableStateOf<String?>(null) }
    val base = "api/workspaces/" + enc(ws.id) + "/channels/" + enc(ch.id)
    LaunchedEffect(base, kind, current) {
        when {
            kind == "Files and links" && ch.id != current -> results = apiAttempt(nav, { error = it }) { Parse.messages(api.get("$base/messages?limit=100")) }
            kind == "Pins" && ch.id != current -> results = apiAttempt(nav, { error = it }) {
                JSONArray(api.get("$base/pins")).objects(Parse::message)
            }
        }
    }
    Column(modifier.background(Web.surface)) {
        val dm = ch.agentId
        val title = when {
            kind == "Info" && dm != null -> "About " + ch.label
            kind == "Pins" -> "Pinned in " + ch.label
            else -> kind
        }
        Bar(title, ch.label.takeUnless { kind == "Pins" }, null) {
            ShellIcon("Close", CLOSE_ICON, onClick = close)
        }
        error?.let { ErrorBanner(it) }
        when (kind) {
            "Info" -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(ch.label, style = MaterialTheme.typography.titleLarge)
                if (dm != null) {
                    Text(agentPresence(status, dm), color = Web.muted)
                    agents.find { it.id == dm }?.let { Text(it.role); Text(it.cli, color = Web.muted) }
                    QuietButton({ action(ChannelAction.Link) }) { Text("Copy link") }
                } else {
                    val flags = listOfNotNull(
                        "private".takeIf { ch.private },
                        "read-only".takeIf { ch.readOnly },
                        "archived".takeIf { ch.archived },
                    ).joinToString(" · ")
                    Text("Link it in a message as ~" + ch.id + if (flags.isNotEmpty()) " · $flags" else "", color = Web.muted)
                    Text("Topic", style = MaterialTheme.typography.titleMedium)
                    if (ch.topic.isBlank()) Text("No topic yet.", color = Web.muted) else ChatInline(ch.topic)
                    if (!ch.archived) {
                        Row(Modifier.horizontalScroll(rememberScrollState())) {
                            if (!guest) {
                                QuietButton({ action(ChannelAction.Topic) }) { Text("Edit topic") }
                                QuietButton({ action(ChannelAction.Rename) }) { Text("Rename") }
                            }
                            QuietButton({ action(ChannelAction.Mute) }) { Text(if (muted) "Unmute" else "Mute") }
                        }
                    }
                    Text("Members (" + ws.agents.size + " agents and you)", style = MaterialTheme.typography.titleMedium)
                    ws.agents.forEach { id ->
                        val agent = agents.find { it.id == id }
                        QuietButton({ if (admin) member(id) }) {
                            Text((agent?.name ?: id) + " · " + agentPresence(status, id) + (agent?.role?.let { " · $it" } ?: ""))
                        }
                    }
                    if (admin) OutlineButton(settings) { Text("Add or remove agents") }
                    Text("In this channel", style = MaterialTheme.typography.titleMedium)
                    QuietButton({ view("Pins") }) { Text("Pinned messages") }
                    QuietButton({ view("Files and links") }) { Text("Files and links") }
                    QuietButton({ action(ChannelAction.Link) }) { Text("Copy link") }
                    if (admin && !ch.archived && ch.id !in setOf("general", "tasks")) QuietButton({ action(ChannelAction.ReadOnly) }) {
                        Text(if (ch.readOnly) "Allow everyone to post" else "Make read-only")
                    }
                    if (!ch.archived && ch.id != "general") QuietButton({ action(ChannelAction.Leave) }) { Text("Leave channel") }
                    if (admin && ch.id !in setOf("general", "tasks")) QuietButton({ action(ChannelAction.Archive) }) {
                        Text(if (ch.archived) "Unarchive" else "Archive channel")
                    }
                }
            }
            "Pins" -> {
                val pinned = if (ch.id == current) localPins else results
                LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp)) {
                    if (pinned == null || pinned.isEmpty()) item {
                        Text(if (pinned == null) "Loading…" else "Nothing pinned yet. Use a message's ⋯ menu to pin it.", Modifier.padding(vertical = 12.dp), color = Web.muted)
                    }
                    items(pinned.orEmpty(), key = { it.id }) { m ->
                        Column(Modifier.padding(vertical = 8.dp)) {
                            Text(m.authorName, style = MaterialTheme.typography.titleMedium)
                            Text(m.text.take(240))
                            QuietButton({ jump(m) }) { Text("Go to message") }
                        }
                    }
                }
            }
            "Files and links" -> FileLinks(if (ch.id == current) localMessages.asReversed() else results?.sortedByDescending { it.ts },
                "No files or links in the loaded messages. Load older messages to look further back.", listOf(ch),
                jump, openFile, openLink)
        }
    }
}
