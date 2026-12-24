package dev.conclavehub

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.SystemClock
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicLong

internal data class PreviewImage(val revision: Long, val bitmap: Bitmap)

internal data class PreviewFrame(val agentId: String, val revision: Long, val jpegOffset: Int)
private const val MAX_JPEG = 32 * 1024
private val previewId = Regex("[a-z0-9][a-z0-9-]{0,39}")

internal fun parsePreviewFrame(bytes: ByteArray): PreviewFrame? {
    val idLength = bytes.firstOrNull()?.toInt()?.and(255) ?: return null
    val offset = 1 + idLength + Int.SIZE_BYTES
    if (idLength == 0 || bytes.size - offset !in 4..MAX_JPEG) return null
    val id = bytes.decodeToString(1, 1 + idLength)
    if (!previewId.matches(id)) return null
    if (bytes[offset] != 0xff.toByte() || bytes[offset + 1] != 0xd8.toByte() ||
        bytes[bytes.lastIndex - 1] != 0xff.toByte() || bytes.last() != 0xd9.toByte()) return null
    val revision = ByteBuffer.wrap(bytes, offset - Int.SIZE_BYTES, Int.SIZE_BYTES).int.toLong() and 0xffffffffL
    return PreviewFrame(id, revision, offset)
}

private data class PreviewRequest(val id: String, val fps: Int, val recipe: String, val revision: Long) {
    fun message() = json("type" to "recipe", "revision" to revision, "recipe" to JSONObject(recipe), "fps" to fps).toString()
}

internal class MakerPreview(val image: State<PreviewImage?>, val error: State<String?>) {
    val ready = derivedStateOf { image.value != null }
}

@Composable
internal fun characterPreview(
    api: Api, id: String, enabled: Boolean, recipe: String, revision: Long, fps: Int, still: Boolean,
): MakerPreview {
    val path = "ws/agents/${enc(id)}/character/preview"
    val error = remember(path, revision, enabled) { mutableStateOf<String?>(null) }
    val frames = previewStream(api, path, enabled, PreviewRequest(id, fps, recipe, revision), still, failure = { error.value = it })
    return remember(frames, id, revision, enabled, error) {
        MakerPreview(derivedStateOf { frames[id]?.takeIf { it.revision == revision } }, error)
    }
}

private data class PreviewPacket(val frame: PreviewFrame, val bytes: ByteArray)

@Composable
private fun previewStream(
    api: Api, path: String, enabled: Boolean, desired: PreviewRequest, still: Boolean,
    failure: (String?) -> Unit,
): Map<String, PreviewImage> {
    val frames = remember(path, still) { mutableStateMapOf<String, PreviewImage>() }
    val subscription = rememberUpdatedState(desired)
    val report = rememberUpdatedState(failure)
    LaunchedEffect(api, path, enabled, still) {
        if (!enabled) return@LaunchedEffect
        val retry = longArrayOf(1000, 2000, 5000, 10000)
        var attempt = 0
        try {
            while (true) {
                val (code, stable) = previewConnection(api, path, subscription, frames, still) {
                    report.value(it)
                }
                frames.clear()
                report.value("Could not show the preview.")
                if (code in setOf(401, 403, 404, 1008, 1009)) break
                if (stable) attempt = 0
                delay(retry[attempt])
                attempt = (attempt + 1).coerceAtMost(retry.lastIndex)
            }
        } finally {
            frames.clear()
        }
    }
    return if (enabled) frames else emptyMap()
}

private suspend fun previewConnection(
    api: Api, path: String, desired: State<PreviewRequest>,
    frames: MutableMap<String, PreviewImage>, still: Boolean, failure: (String?) -> Unit,
): Pair<Int, Boolean> = coroutineScope {
    val openedAt = AtomicLong(-1)
    val opened = CompletableDeferred<Unit>()
    val closed = CompletableDeferred<Int>()
    val wakeDecoder = Channel<Unit>(Channel.CONFLATED)
    val pending = mutableMapOf<String, PreviewPacket>()
    val failures = mutableMapOf<String, Pair<Long, String>>()
    val lock = Any()
    val socket = api.openPreviewStream(path, object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            openedAt.set(SystemClock.elapsedRealtime())
            opened.complete(Unit)
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (bytes.size > MAX_JPEG + 256 + Int.SIZE_BYTES) return
            val data = bytes.toByteArray()
            val frame = parsePreviewFrame(data) ?: return
            synchronized(lock) {
                val sub = desired.value
                if (frame.agentId != sub.id || frame.revision != sub.revision) return
                failures.remove(frame.agentId)
                pending[frame.agentId] = PreviewPacket(frame, data)
            }
            wakeDecoder.trySend(Unit)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val error = runCatching { JSONObject(text) }.getOrNull() ?: return
            if (error.optString("type") != "error") return
            synchronized(lock) {
                val sub = desired.value
                val revision = error.optLong("revision", sub.revision)
                if (revision != sub.revision) return
                pending.remove(sub.id)
                failures[sub.id] = revision to error.optString("message")
            }
            wakeDecoder.trySend(Unit)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            val retryable = code == 1008 && reason in setOf("Camera viewer limit reached", "Camera canvas limit reached",
                "Camera control rate exceeded")
            closed.complete(if (retryable) 429 else code)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            closed.complete(response?.code ?: -1)
        }
    })
    val send = launch {
        opened.await()
        var sent: PreviewRequest? = null
        snapshotFlow { desired.value }.collectLatest { sub ->
            if (sub.revision != sent?.revision) frames.clear()
            if (sent != null) delay(220)
            if (sent?.fps != sub.fps || sent?.revision != sub.revision) socket.send(sub.message())
            sent = sub
        }
    }
    val decode = launch {
        var scratch: Bitmap? = null
        try {
            for (signal in wakeDecoder) {
                while (true) {
                    val packet = synchronized(lock) {
                        failures.forEach { (id, issue) ->
                            if (issue.first == desired.value.revision) {
                                frames.remove(id)
                                failure(issue.second)
                            }
                        }
                        failures.clear()
                        pending.entries.firstOrNull()?.let { pending.remove(it.key) }
                    } ?: break
                    val frame = packet.frame
                    if (still && frames[frame.agentId]?.revision == frame.revision) continue
                    val image = withContext(Dispatchers.Default) {
                        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        val length = packet.bytes.size - frame.jpegOffset
                        BitmapFactory.decodeByteArray(packet.bytes, frame.jpegOffset, length, options)
                        if (options.outWidth !in 1..360 || options.outHeight !in 1..270 || options.outMimeType != "image/jpeg")
                            return@withContext null
                        options.inJustDecodeBounds = false
                        options.inMutable = true
                        options.inPreferredConfig = Bitmap.Config.ARGB_8888
                        options.inBitmap = scratch?.takeIf { it.allocationByteCount >= options.outWidth * options.outHeight * 4 }
                        val decoded = try {
                            BitmapFactory.decodeByteArray(packet.bytes, frame.jpegOffset, length, options)
                        } catch (_: IllegalArgumentException) {
                            options.inBitmap = null
                            BitmapFactory.decodeByteArray(packet.bytes, frame.jpegOffset, length, options)
                        } ?: return@withContext null
                        if (decoded !== scratch) scratch?.recycle()
                        scratch = decoded
                        // Compose can still be drawing the prior bitmap when the next JPEG arrives.
                        decoded.copy(Bitmap.Config.ARGB_8888, false)
                    }
                    synchronized(lock) {
                        val sub = desired.value
                        if (!closed.isCompleted && frame.revision == sub.revision && frame.agentId == sub.id &&
                            frame.agentId !in pending && frame.agentId !in failures) {
                            if (image == null) frames.remove(frame.agentId) else {
                                frames[frame.agentId] = PreviewImage(frame.revision, image)
                                failure(null)
                            }
                        } else image?.recycle()
                    }
                }
            }
        } finally {
            scratch?.recycle()
        }
    }
    try {
        val code = closed.await()
        val openedTime = openedAt.get()
        code to (openedTime >= 0 && SystemClock.elapsedRealtime() - openedTime >= 10_000)
    } finally {
        send.cancel()
        decode.cancel()
        wakeDecoder.close()
        socket.cancel()
    }
}
