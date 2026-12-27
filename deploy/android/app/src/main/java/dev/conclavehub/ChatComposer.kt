@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package dev.conclavehub

import android.content.ContentResolver
import android.content.Context
import android.app.Activity
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.net.Uri
import android.provider.OpenableColumns
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import java.io.IOException
import java.text.DateFormat
import java.util.Calendar
import java.util.Date
import java.util.UUID
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject

internal data class ChatEmoji(val glyph: String, val names: List<String>, val category: String) {
    val name get() = names.first()
}

@Composable
internal fun rememberChatEmoji(): List<ChatEmoji> {
    val context = LocalContext.current
    return remember(context) {
        context.assets.open("chat-emoji.txt").bufferedReader().useLines { lines ->
            lines.map {
                val (category, value) = it.split('\t', limit = 2)
                val parts = value.split(' ')
                ChatEmoji(parts.first(), parts.drop(1), category)
            }.toList()
        }
    }
}

private fun List<ChatEmoji>.search(query: String): List<ChatEmoji> {
    val q = query.trim().removePrefix(":").lowercase()
    return filter { it.names.any { name -> q in name } }.sortedBy { e -> e.names.none { it.startsWith(q) } }
}

internal val quickReactions = listOf("👍", "❤️", "😄", "🎉", "👀", "🙏", "✅", "🚀")

@Composable
internal fun EmojiDialog(title: String, emoji: List<ChatEmoji>, close: () -> Unit, pick: (String) -> Unit) {
    var query by remember { mutableStateOf("") }
    val context = LocalContext.current
    val customState = LocalCustomEmoji.current
    val customSorted = remember(customState.names) { customState.names.sorted() }
    val customMatches = remember(customSorted, query) {
        val q = query.trim().removePrefix(":").removeSuffix(":").lowercase()
        val list = if (q.isEmpty()) customSorted
        else customSorted.filter { q in it }.sortedBy { !it.startsWith(q) }
        list.take(40).map { ChatEmoji(":$it:", listOf(it), "Custom") }
    }
    val recent = remember(context) {
        recentEmoji(context).take(9).map { glyph ->
            emoji.firstOrNull { it.glyph == glyph } ?: ChatEmoji(glyph, listOf(glyph), "")
        }
    }
    val groups = remember(emoji, query, recent, customMatches) {
        if (query.isNotBlank()) buildMap {
            if (customMatches.isNotEmpty()) put("Custom", customMatches)
            put("", emoji.search(query).take(80))
        } else buildMap {
            if (recent.isNotEmpty()) put("Recently used", recent)
            if (customMatches.isNotEmpty()) put("Custom", customMatches)
            putAll(emoji.groupBy { it.category })
        }
    }
    AlertDialog(onDismissRequest = close, title = { Text(title) }, text = {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            WebField(query, { query = it }, placeholder = { Text("Search emoji") }, singleLine = true)
            if (groups.values.all { it.isEmpty() }) Text("No emoji called “$query”.")
            LazyVerticalGrid(GridCells.Adaptive(48.dp), Modifier.heightIn(max = 230.dp)) {
                groups.forEach { (category, entries) ->
                    if (category.isNotEmpty()) item(span = { GridItemSpan(maxLineSpan) }) {
                        Text(category, Modifier.padding(top = 8.dp), color = Web.muted)
                    }
                    items(entries) { e ->
                        val customName = customState.customNameOf(e.glyph)
                        QuietButton({ pick(e.glyph) }, Modifier.semantics { contentDescription = e.name },
                            contentPadding = PaddingValues(4.dp)) {
                            if (customName != null && customState.api != null) CustomEmojiImage(customState.api, customName, 24.dp)
                            else Text(e.glyph, style = MaterialTheme.typography.titleLarge)
                        }
                    }
                }
            }
        }
    }, confirmButton = { QuietButton(close) { Text("Close") } })
}

private data class Format(val label: String, val icon: String, val prefix: String, val suffix: String = "", val line: Boolean = false)
private val formats = listOf(
    Format("Bold", "M6 12h9a4 4 0 0 1 0 8H6V4h8a4 4 0 0 1 0 8", "**", "**"),
    Format("Italic", "M19 4h-9M14 20H5M15 4 9 20", "_", "_"),
    Format("Strikethrough", "M16 4H9a3 3 0 0 0-2.83 4M14 12a4 4 0 0 1 0 8H6M4 12h16", "~~", "~~"),
    Format("Heading", "M6 12h12M6 20V4M18 20V4", "### ", line = true),
    Format("Link", "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71", "[", "](https://)"),
    Format("Code", "M16 18l6-6-6-6M8 6l-6 6 6 6", "\u0060", "\u0060"),
    Format("Quote", "M17 6H3M21 12H8M21 18H8M3 12v6", "> ", line = true),
    Format("Bulleted list", "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01", "- ", line = true),
    Format("Numbered list", "M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1", "1. ", line = true),
)
internal val slashHelp = listOf(
    "/goal @agent text" to "give an agent a goal",
    "/learn @agent text" to "teach an agent a skill",
    "/search words" to "search this workspace",
    "/stop" to "emergency stop: every agent",
    "/help" to "this list",
)
internal val chatCommand = Regex("""^/(\w+)\s*([\s\S]*)$""")

private val completion = Regex("""(?:^|\s)([@#~:])([\w+-]{0,40})$""")
private val shortcode = Regex(""":([a-z0-9_+-]{1,40}):""", RegexOption.IGNORE_CASE)
private const val maxMessage = 8000
private const val fileLimit = 25L * 1024 * 1024

private data class Upload(val id: String, val label: String, val name: String? = null, val percent: Int? = null, val error: String? = null)

private fun fileBody(resolver: ContentResolver, uri: Uri, size: Long, progress: (Int) -> Unit): RequestBody {
    val mediaType = resolver.getType(uri)?.toMediaTypeOrNull()
    return object : RequestBody() {
        override fun contentLength() = size
        override fun contentType() = mediaType
        override fun isOneShot() = true
        override fun writeTo(sink: BufferedSink) {
            val input = resolver.openInputStream(uri) ?: throw IOException("Upload failed")
            input.use {
                val buffer = ByteArray(8192)
                var sent = 0L
                var previous = -1
                while (true) {
                    val n = it.read(buffer)
                    if (n < 0) break
                    sent += n
                    if (sent > fileLimit) throw IOException("That file is over 25 MB")
                    sink.write(buffer, 0, n)
                    val percent = if (size > 0) ((sent * 100 / size).toInt()).coerceIn(0, 100) else 0
                    if (percent != previous) {
                        previous = percent
                        if (size > 0) progress(percent)
                    }
                }
            }
        }
    }
}

/** One tool of the message box: a line icon, as on the web. */
@Composable
private fun ToolIcon(icon: String, label: String, enabled: Boolean = true, active: Boolean = false, primary: Boolean = false, width: Int = 34, click: () -> Unit) {
    val fill = when { primary && enabled -> Web.accent; primary -> Web.surface3; active -> Web.accentSoft; else -> Color.Transparent }
    val ink = when { primary && enabled -> Web.accentInk; active -> Web.accent; else -> Web.text2 }
    WebButton(click, Modifier.width(width.dp).semantics { contentDescription = label }, enabled, ink, fill, Color.Transparent, 34.dp, PaddingValues(0.dp)) {
        WebIcon(icon, ink, Modifier.size(if (primary) 16.dp else 18.dp))
    }
}

/** What stays in the box once `sent` is delivered: the start of the next message, typed while it was on its way. */
internal fun typedSince(now: String, sent: String): String = if (now.startsWith(sent)) now.removePrefix(sent).trimStart() else now

@Composable
internal fun ChatComposer(api: Api, nav: Nav, user: String, workspace: String, channel: String, thread: String?,
                          hint: String, draft: String?, agents: List<Agent>, channels: List<Channel>,
                          enabled: Boolean = true, shortcut: (@Composable () -> Unit)? = null,
                          talkMode: Boolean = false, onToggleTalkMode: (() -> Unit)? = null,
                          onDraft: (String, String) -> Unit,
                          onCommand: (suspend (String) -> Boolean)? = null,
                          onSent: suspend (JSONObject) -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val resolver = context.contentResolver
    val emoji = rememberChatEmoji()
    val customEmoji = LocalCustomEmoji.current.names
    val draftKey = listOfNotNull(workspace, channel, thread).joinToString(":")
    val pendingKey = "draft:$user:$draftKey"
    val initial = remember(pendingKey) { api.deviceText(pendingKey) ?: draft.orEmpty() }
    var edited by remember(pendingKey) { mutableStateOf(false) }
    var value by remember(pendingKey) { mutableStateOf(TextFieldValue(initial, TextRange(initial.length))) }
    var attachments by remember(pendingKey) { mutableStateOf<List<Upload>>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    var formatting by remember { mutableStateOf(api.deviceInt("hideChatFormatting") == 0) }
    var ctrlEnter by remember { mutableStateOf(api.deviceInt("chatCtrlEnter") == 1) }
    var preview by remember { mutableStateOf(false) }
    var popup by remember { mutableStateOf("") }
    var priority by remember { mutableStateOf("") }
    var ack by remember { mutableStateOf(false) }
    var retryAt by remember { mutableStateOf<Long?>(null) }

    val voiceLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
        if (!spoken.isNullOrEmpty()) {
            val start = value.selection.min.coerceIn(0, value.text.length)
            val end = value.selection.max.coerceIn(start, value.text.length)
            val prefix = if (start > 0 && !value.text[start - 1].isWhitespace()) " " else ""
            val updated = value.text.replaceRange(start, end, prefix + spoken)
            if (updated.length <= maxMessage) {
                val nextCursor = start + prefix.length + spoken.length
                val nextVal = TextFieldValue(updated, TextRange(nextCursor))
                edited = true
                api.saveDeviceText(pendingKey, nextVal.text)
                onDraft(draftKey, nextVal.text)
                value = nextVal
            }
        }
    }

    fun change(next: TextFieldValue) {
        if (next.text.length > maxMessage) return
        if (next.text != value.text) {
            edited = true
            api.saveDeviceText(pendingKey, next.text)
            onDraft(draftKey, next.text)
        }
        value = next
    }

    LaunchedEffect(draft, pendingKey) {
        if (!edited && api.deviceText(pendingKey) == null && draft != null && draft != value.text) {
            value = TextFieldValue(draft, TextRange(draft.length))
        }
    }
    LaunchedEffect(value.text, pendingKey) {
        val pending = api.deviceText(pendingKey) ?: return@LaunchedEffect
        delay(if (pending.isEmpty()) 0 else 800)
        apiAttempt(nav, {}) { api.syncDraft(pendingKey, draftKey, pending) }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        uris.take((10 - attachments.size).coerceAtLeast(0)).forEach { uri ->
            val item = Upload(UUID.randomUUID().toString(), "Attachment")
            attachments = attachments + item
            fun update(change: (Upload) -> Upload) {
                attachments = attachments.map { if (it.id == item.id) change(it) else it }
            }
            scope.launch {
                val uploaded = apiAttempt(nav, { cause -> update { it.copy(error = cause) } }) {
                    val info = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
                            if (it.moveToFirst()) (it.getString(0) ?: "file") to (if (it.isNull(1)) -1L else it.getLong(1)) else null
                        } ?: ("file" to -1L)
                    }
                    val (name, size) = info
                    update { it.copy(label = name) }
                    require(size <= fileLimit) { "That file is over 25 MB" }
                    val body = fileBody(resolver, uri, size) { percent -> scope.launch { update { it.copy(percent = percent) } } }
                    JSONObject(api.upload("api/workspaces/" + enc(workspace) + "/files", name, body)).getString("name")
                }
                if (uploaded != null) update { it.copy(name = uploaded, percent = 100) }
            }
        }
    }

    val files = attachments.mapNotNull { it.name }
    val canSend = enabled && !busy && (value.text.isNotBlank() || files.isNotEmpty()) &&
        attachments.none { it.name == null && it.error == null }

    fun submit(at: Long? = null) {
        if (!canSend) return
        val byName = emoji.flatMap { e -> e.names.map { it to e.glyph } }.toMap()
        val body = json("text" to shortcode.replace(value.text.trim()) { byName[it.groupValues[1].lowercase()] ?: it.value })
        if (thread != null) body.put("thread", thread)
        if (files.isNotEmpty()) body.put("files", JSONArray(files))
        if (priority.isNotEmpty()) body.put("priority", priority)
        if (ack) body.put("requestAck", true)
        if (at != null) body.put("at", at)
        retryAt = at
        val sent = value.text
        busy = true
        error = null
        status = null
        popup = ""
        scope.launch {
            var command = false
            val result = apiAttempt(nav, { error = it }) {
                command = files.isEmpty() && at == null && onCommand?.invoke(sent.trim()) == true
                if (command) JSONObject() else JSONObject(api.post("api/workspaces/" + enc(workspace) + "/channels/" + enc(channel) + "/messages", body))
            }
            if (result != null) {
                val rest = typedSince(value.text, sent)
                // Unchanged text keeps its cursor; a cleared or cut one ends at the last letter typed.
                if (rest != value.text) change(TextFieldValue(rest, TextRange(rest.length)))
                attachments = emptyList()
                priority = ""
                ack = false
                preview = false
                val scheduled = result.optJSONObject("scheduled")
                if (scheduled != null) {
                    val whenScheduled = DateFormat.getDateTimeInstance().format(Date(scheduled.optLong("at")))
                    status = "Scheduled for $whenScheduled. See Scheduled in the sidebar to cancel it."
                } else if (!command) apiAttempt(nav, { status = it }) { onSent(result) }
            }
            busy = false
        }
    }

    fun insert(start: Int, end: Int, text: String, selection: TextRange = TextRange(start + text.length)) {
        change(TextFieldValue(value.text.replaceRange(start, end, text), selection))
    }
    fun applyFormat(format: Format) {
        val start = value.selection.min
        val end = value.selection.max
        if (format.line) {
            val from = value.text.lastIndexOf('\n', start - 1) + 1
            val marked = value.text.substring(from, end).split('\n').mapIndexed { index, line ->
                (if (format.prefix == "1. ") (index + 1).toString() + ". " else format.prefix) + line
            }.joinToString("\n")
            insert(from, end, marked)
        } else {
            val marked = format.prefix + value.text.substring(start, end) + format.suffix
            insert(start, end, marked, TextRange(start + format.prefix.length, end + format.prefix.length))
        }
    }

    val before = value.text.take(value.selection.end)
    val match = completion.find(before)?.takeIf { value.selection.collapsed }
    val query = match?.groupValues?.get(2)?.lowercase().orEmpty()
    val token = match?.groupValues?.get(1)
    val slash = before.takeIf { onCommand != null && value.selection.collapsed && Regex("""^/\w*$""").matches(it) }
    val broadcastMentions = if (channel.startsWith("dm-")) emptyList() else listOf(
        "@channel (notify people)" to "@channel ",
        "@here (notify people)" to "@here ",
        "@all (notify people)" to "@all ",
    ).filter { it.second.drop(1).startsWith(query) }
    val suggestions = when (token) {
        "@" -> (agents.filter { it.id.startsWith(query) || it.name.startsWith(query, ignoreCase = true) }
            .map { it.name to ("@" + it.name + " ") } + broadcastMentions).take(8)
        "#", "~" -> channels.filter { it.agentId == null && !it.archived && it.id.startsWith(query) }
            .take(6).map { it.label to ("~" + it.id + " ") }
        ":" -> if (query.length < 2) emptyList() else (
            customEmoji.filter { it.startsWith(query) || query in it }
                .sortedBy { !it.startsWith(query) }
                .take(4).map { ":$it:" to ":$it: " } +
            emoji.search(query).take(8).map { it.glyph + " :" + it.name + ":" to (it.glyph + " ") }
        ).take(8)
        else -> emptyList()
    }
    Column(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 16.dp)) {
        if (slash != null && !preview) {
            Row(Modifier.horizontalScroll(rememberScrollState())) {
                slashHelp.filter { it.first.startsWith(slash) }.forEach { (usage, help) ->
                    QuietButton({
                        val command = usage.substringBefore(' ') + " "
                        insert(0, before.length, command)
                    }) { Text("$usage · $help") }
                }
            }
        }
        if (suggestions.isNotEmpty() && match != null && !preview) {
            Row(Modifier.horizontalScroll(rememberScrollState())) {
                suggestions.forEach { (label, replacement) ->
                    QuietButton({
                        val start = before.length - query.length - 1
                        insert(start, before.length, replacement)
                    }) { Text(label) }
                }
            }
        }
        var focused by remember { mutableStateOf(false) }
        Column(Modifier.fillMaxWidth().background(Web.surface, Web.control)
            .border(Web.stroke, if (focused) Web.borderStrong else Web.border, Web.control)) {
            if (enabled && formatting && !preview) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 2.dp)) {
                    formats.forEach { format -> ToolIcon(format.icon, format.label, enabled = !busy) { applyFormat(format) } }
                }
                androidx.compose.material3.HorizontalDivider(color = Web.border)
            }
            if (preview) {
                Column(Modifier.heightIn(max = 140.dp).verticalScroll(rememberScrollState()).padding(12.dp)) {
                    ChatBody(value.text, collapse = false)
                }
            } else {
                BasicTextField(value, ::change,
                    modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }
                        .semantics { contentDescription = hint }.onPreviewKeyEvent { event ->
                            if (event.key != Key.Enter || event.isShiftPressed || (ctrlEnter && !event.isCtrlPressed)) {
                                return@onPreviewKeyEvent false
                            }
                            if (event.type == KeyEventType.KeyDown) submit()
                            true
                        },
                    enabled = enabled, maxLines = 5, // stays on while sending: disabling it closes the keyboard
                    textStyle = webText(15, line = 22).copy(color = Web.text),
                    cursorBrush = SolidColor(Web.accent),
                    decorationBox = { inner ->
                        Box(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = 12.dp, bottom = 4.dp)) {
                            if (value.text.isEmpty()) Text(hint, color = Web.muted, style = webText(15, line = 22))
                            inner()
                        }
                    })
            }
            if (attachments.isNotEmpty()) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                    attachments.forEach { item ->
                        Column(Modifier.padding(end = 8.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(item.label)
                                QuietButton({ attachments = attachments.filterNot { it.id == item.id } }, enabled = !busy) { Text("Remove") }
                            }
                            if (item.error != null) Text(item.error, color = Web.errorInk)
                            else if (item.name == null) {
                                val percent = item.percent
                                if (percent != null) {
                                    LinearProgressIndicator(progress = { percent / 100f }, modifier = Modifier.width(100.dp))
                                    Text(percent.toString() + "%", color = Web.muted)
                                } else {
                                    LinearProgressIndicator(Modifier.width(100.dp))
                                    Text("Uploading…", color = Web.muted)
                                }
                            }
                        }
                    }
                }
            }
            if (enabled) {
                Row(Modifier.fillMaxWidth().padding(start = 6.dp, end = 6.dp, top = 2.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                        ToolIcon("M12 5v14M5 12h14", "Attach files", enabled = !busy && attachments.size < 10) { picker.launch("*/*") }
                        ToolIcon("M4 7V4h16v3M9 20h6M12 4v16", if (formatting) "Hide formatting" else "Show formatting", active = formatting) {
                            formatting = !formatting
                            api.saveDeviceInt("hideChatFormatting", if (formatting) 0 else 1)
                        }
                        ToolIcon("M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01", "Emoji", enabled = !busy) { popup = "emoji" }
                        ToolIcon("M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94", "Mention someone", enabled = !busy && !preview) {
                            val start = value.selection.min
                            insert(start, value.selection.max, if (start > 0 && !value.text[start - 1].isWhitespace()) " @" else "@")
                        }
                        ToolIcon("M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 8v4M12 16h.01", "Message priority", enabled = !busy,
                            active = priority.isNotEmpty() || ack) { popup = "priority" }
                        ToolIcon("M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
                            if (preview) "Back to editing" else "Preview", active = preview) { preview = !preview }
                        ToolIcon("M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3M19 11a7 7 0 0 1-14 0M12 18v4", "Voice dictation", enabled = !busy) {
                            runCatching { voiceLauncher.launch(buildSpeechIntent("Dictate message")) }
                                .onFailure { status = "Voice input not available on this device" }
                        }
                        if (onToggleTalkMode != null) ToolIcon("M11 5L6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13",
                            if (talkMode) "Stop reading answers aloud" else "Read answers aloud", active = talkMode, click = onToggleTalkMode)
                    }
                    if (androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp >= 900 && thread == null) QuietButton({
                        ctrlEnter = !ctrlEnter
                        api.saveDeviceInt("chatCtrlEnter", if (ctrlEnter) 1 else 0)
                    }, modifier = Modifier.semantics { contentDescription = "Change how a message is sent" }) {
                        Text(if (ctrlEnter) "Ctrl+Enter to send" else "Enter to send", color = Web.muted, style = MaterialTheme.typography.labelMedium)
                    }
                    ToolIcon("M22 2 11 13M22 2l-7 20-4-9-9-4z", "Send", enabled = canSend, primary = true) { submit() }
                    Spacer(Modifier.width(1.dp))
                    Box {
                        ToolIcon("M6 9l6 6 6-6", "Schedule message", enabled = canSend, primary = true, width = 24) { popup = "schedule" }
                        WebMenu(popup == "schedule", { popup = "" }) {
                            scheduleChoices().forEach { (label, at) ->
                                WebMenuItem({ Text(label) }, { submit(at) })
                            }
                            WebMenuItem({ Text("Choose a time") }, {
                                popup = ""
                                chooseDate(context) { submit(it) }
                            })
                        }
                    }
                    if (maxMessage - value.text.length <= 1000) Meta((maxMessage - value.text.length).toString() + " left")
                }
            }
        }
        if (shortcut != null) shortcut()
        error?.let {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(it, color = Web.errorInk, modifier = Modifier.weight(1f))
                QuietButton({ submit(retryAt) }, enabled = canSend) { Text("Retry") }
            }
        }
        status?.let { Text(it, color = Web.muted) }
    }
    if (popup == "emoji") EmojiDialog("Insert emoji", emoji, { popup = "" }) {
        popup = ""
        noteReaction(context, it)
        insert(value.selection.min, value.selection.max, it)
    }
    if (popup == "priority") AlertDialog(onDismissRequest = { popup = "" }, title = { Text("Message priority") },
        text = {
            Column {
                Choice("Priority", priority, listOf("" to "Standard", "important" to "Important", "urgent" to "Urgent")) { priority = it }
                CheckLabel("Request acknowledgement", ack) { ack = it }
            }
        }, confirmButton = { QuietButton({ popup = "" }) { Text("Done") } })
}

internal fun tomorrowAtNine(): Calendar = Calendar.getInstance().apply {
    add(Calendar.DAY_OF_YEAR, 1)
    set(Calendar.HOUR_OF_DAY, 9)
    set(Calendar.MINUTE, 0)
    set(Calendar.SECOND, 0)
    set(Calendar.MILLISECOND, 0)
}

private fun scheduleChoices(): List<Pair<String, Long>> {
    val tomorrow = tomorrowAtNine()
    val monday = tomorrowAtNine().apply {
        add(Calendar.DAY_OF_YEAR, (Calendar.MONDAY - get(Calendar.DAY_OF_WEEK) + 7) % 7)
    }
    return listOf("In 1 hour" to (System.currentTimeMillis() + 3600000),
        "Tomorrow at 9:00" to tomorrow.timeInMillis, "Monday at 9:00" to monday.timeInMillis)
}

private fun chooseDate(context: Context, pick: (Long) -> Unit) {
    val date = Calendar.getInstance().apply { add(Calendar.HOUR_OF_DAY, 1) }
    DatePickerDialog(context, { _, year, month, day ->
        TimePickerDialog(context, { _, hour, minute ->
            date.set(year, month, day, hour, minute, 0)
            pick(date.timeInMillis)
        }, date.get(Calendar.HOUR_OF_DAY), date.get(Calendar.MINUTE), android.text.format.DateFormat.is24HourFormat(context)).show()
    }, date.get(Calendar.YEAR), date.get(Calendar.MONTH), date.get(Calendar.DAY_OF_MONTH)).show()
}
