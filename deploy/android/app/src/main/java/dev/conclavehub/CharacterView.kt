package dev.conclavehub

import android.animation.ValueAnimator
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sin

/** A downloaded picture and the width it has on the server, which a smaller decode is scaled against. */
internal class CharacterPicture(val bitmap: Bitmap, val width: Int)

internal class CharacterArt(val layout: CharacterLayout, val sheet: Bitmap, val room: Bitmap, val scale: Float, val mug: Boolean, val meeting: Boolean)

private val characterLoads = Semaphore(2)

private suspend fun picture(api: Api, path: String): CharacterPicture {
    val key = api.baseUrl + "/" + path
    api.characters.get(key)?.let { return it }
    val bytes = api.asset(path, 2 shl 20)
    return withContext(Dispatchers.Default) {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        val width = options.outWidth
        options.inSampleSize = sampleSize(width, options.outHeight)
        options.inJustDecodeBounds = false
        CharacterPicture(checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)), width)
    }.also { api.characters.put(key, it) }
}

/** The stored character at `path`, or null when there is none or this server has no such route. */
private suspend fun metadata(api: Api, path: String): JSONObject? = try {
    api.get(path).takeIf { it != "null" }?.let(::JSONObject)
} catch (err: CancellationException) {
    throw err
} catch (_: Exception) {
    null
}

/** The meeting character, else the saved one; null when the agent has neither. */
private suspend fun loadCharacter(api: Api, agent: Agent): CharacterArt? = characterLoads.withPermit {
    try {
        // Your own tile: the web stores what it drew for you beside your profile.
        val base = if (agent.id.startsWith("user:")) "api/conclavehub/profile/character" else "api/agents/${enc(agent.id)}/character"
        var meeting = metadata(api, "$base/meeting")
        val saved = if (!agent.avatar.startsWith("character:")) null else metadata(api, base)
            ?.takeIf { agent.avatar == "character:" + it.getJSONObject("assets").str("still") }
        // A meeting character of an older choice waits for the web to draw it again.
        if (saved != null && meeting?.str("hash") != saved.str("hash")) meeting = null
        val data = meeting ?: saved ?: return@withPermit null
        val root = if (meeting != null) "$base/meeting" else base
        val assets = data.getJSONObject("assets")
        val layout = CharacterLayout.parse(data.getJSONObject("layout"))
        val sheet = picture(api, "$root/sheet/${assets.getString("sheet")}.webp")
        val room = picture(api, "$root/room/${assets.getString("room")}.webp")
        CharacterArt(layout, sheet.bitmap, room.bitmap, layout.scale * sheet.bitmap.width / sheet.width,
            data.getJSONObject("recipe").optString("d3") == "mug", meeting != null)
    } catch (err: CancellationException) {
        throw err
    } catch (_: Exception) {
        null
    }
}

/** Draws one character the way `paint` and `drawStill` do in `player.js`, without allocating per frame. */
private class CharacterPainter(private val art: CharacterArt) {
    private val s = CHARACTER_SIZE
    private val pivotX = s / 2
    private val pivotY = s * .555f
    private val bitmaps = Paint(Paint.FILTER_BITMAP_FLAG)
    private val shapes = Paint(Paint.ANTI_ALIAS_FLAG)
    private val src = IntArray(4)
    private val dst = FloatArray(4)
    private val from = Rect()
    private val to = RectF()
    private val star = Path()
    private lateinit var g: Canvas

    private fun sprite(p: SheetPart?, pad: Float = 0f, dy: Float = 0f) {
        if (p == null) return
        spriteRects(p, art.scale, pad, 0f, dy, src, dst)
        from.set(src[0], src[1], src[2], src[3])
        to.set(dst[0], dst[1], dst[2], dst[3])
        g.drawBitmap(art.sheet, from, to, bitmaps)
    }

    private fun alpha(value: Float) {
        bitmaps.alpha = (value.coerceIn(0f, 1f) * 255).roundToInt()
    }

    /** Covers the tile with the person in the middle, as the web's canvas and its `object-fit: cover` do. The
     * saved picture is square, so a wide tile keeps more of its top, where the head is, than the web's 55%. */
    private fun beginFrame(yaw: Float) {
        val room = art.room
        val roomWidth = s * room.width / room.height
        val frame = s * minOf(tileWidth / tileHeight, roomWidth / s)
        val tile = maxOf(tileWidth / frame, tileHeight / s)
        g.save()
        g.translate((tileWidth - frame * tile) / 2, (tileHeight - s * tile) * if (art.meeting) .5f else .2f)
        g.scale(tile, tile)
        if (roomWidth > s) to.set((frame - roomWidth) / 2, 0f, (frame + roomWidth) / 2, s)
        else to.set((frame - s) / 2 - yaw * 8 - 4, -4f, (frame + s) / 2 - yaw * 8 + 4, s + 4)
        g.drawBitmap(room, null, to, bitmaps)
        g.translate((frame - s) / 2, 0f)
    }

    fun still(canvas: Canvas, width: Int, height: Int) {
        g = canvas
        val head = art.layout.heads[6]
        frame(width, height) {
            beginFrame(0f)
            sprite(head.k); sprite(art.layout.body); sprite(head.f); sprite(head.b)
            sprite(art.layout.desk, dy = 2f)
            for (arm in art.layout.arm) sprite(arm.rest)
            g.restore()
        }
    }

    private var tileWidth = 0f
    private var tileHeight = 0f

    /** A Compose canvas can be as large as the window: clip to the node and measure against it. */
    private inline fun frame(width: Int, height: Int, draw: () -> Unit) {
        tileWidth = width.toFloat()
        tileHeight = height.toFloat()
        g.save()
        g.clipRect(0f, 0f, tileWidth, tileHeight)
        draw()
        g.restore()
    }

    private fun headTransform(a: CharacterAnim, roll: Float, br: Float, by: Float) {
        val now = a.now / 1000
        val turn = a.yaw.v / .065f
        g.translate(
            pivotX + (if (a.base == "stuck") sin(now * 22).toFloat() * 2 else 0f) +
                (if (a.pit.v > .2f) 0f else (turn - turn.roundToInt()) * 1.6f),
            pivotY + by * 1.6f + a.py.v,
        )
        g.rotate(Math.toDegrees((roll + br * .008f).toDouble()).toFloat())
        g.translate(-pivotX, -pivotY)
    }

    private fun face(a: CharacterAnim, head: Head) {
        sprite(head.f)
        head.e[a.ev]?.let { sprite(it, 2f) }
        if (a.mo > 0) sprite(head.m[a.mo], 2f)
        g.save()
        g.translate(0f, (if (a.base == "working") 1 else 0) - a.brow.v * 4)
        sprite(head.b)
        g.restore()
    }

    fun paint(canvas: Canvas, width: Int, height: Int, a: CharacterAnim, ultra: Boolean) {
        g = canvas
        frame(width, height) {
            val now = a.now / 1000
            val br = sin((now + a.ph) / a.bp * 6.283).toFloat()
            val hi = a.head
            val heads = art.layout.heads
            val head = heads[hi]
            val yf = a.turn - hi
            val next = hi + sign(yf).toInt()
            val blend = if (ultra && a.pit.v <= .2f && abs(yf) > .05f && next in 0..12) heads[next] else null
            beginFrame(a.yaw.v)
            val by = br * 1.5f - a.hop
            val sy = 1 + a.sq.v * .04f + br * .006f
            val sx = 1 - a.sq.v * .03f
            g.save()
            headTransform(a, a.hair.v, br, by)
            sprite(head.k)
            g.restore()
            g.save()
            g.translate(s / 2, s * .82f)
            g.scale(sx, sy)
            g.translate(-s / 2, -s * .82f + by)
            sprite(art.layout.body)
            g.restore()
            g.save()
            headTransform(a, a.roll.v, br, by)
            face(a, head)
            if (blend != null) {
                alpha(abs(yf))
                face(a, blend)
                alpha(1f)
            }
            if (a.base == "stuck") {
                val q = ((now * .6 + a.ph) % 1).toFloat()
                shapes.style = Paint.Style.FILL
                shapes.color = 0xFF9FE0FF.toInt()
                shapes.alpha = ((1 - q) * 255).toInt()
                to.set(s * .66f - 5, s * .27f + q * 16 - 8, s * .66f + 5, s * .27f + q * 16 + 8)
                g.drawOval(to, shapes)
            }
            g.restore()
            sprite(art.layout.desk, dy = 2f)
            if (art.mug) steam(now, a.ph, s * .79f)
            for (i in 0..1) {
                g.save()
                g.translate(0f, by * .7f)
                sprite(a.armPart(art.layout, i))
                g.restore()
            }
            val lap = art.layout.lap
            if (a.lap.v > .03f && lap != null) {
                // It opens from its lower edge.
                val h = lap[3] * minOf(1.04f, a.lap.v)
                spriteRects(lap, art.scale, 0f, 0f, 0f, src, dst)
                from.set(src[0], src[1], src[2], src[3])
                to.set(dst[0], dst[3] - h, dst[2], dst[3])
                alpha(a.lap.v * 3)
                g.drawBitmap(art.sheet, from, to, bitmaps)
                alpha(1f)
            }
            if (a.base == "done" && a.now - a.sparkT < 2600) sparks(((a.now - a.sparkT) / 1000).toFloat())
            g.restore()
        }
    }

    private fun steam(now: Double, ph: Double, x: Float) {
        shapes.style = Paint.Style.STROKE
        shapes.strokeWidth = 3f
        shapes.color = -1
        for (j in 0..2) {
            val q = ((now * .35 + j / 3.0 + ph) % 1).toFloat()
            shapes.alpha = (.28f * (1 - q) * 255).toInt()
            val y = s * .895f - q * 34
            g.drawLine(x + sin(q * 6 + j) * 4, y, x + sin(q * 6 + j + 1) * 5, y - 10, shapes)
        }
    }

    private fun sparks(q: Float) {
        shapes.style = Paint.Style.FILL
        for (j in 0..9) {
            val angle = j * .628f
            val radius = 60 + q * 70
            val z = maxOf(0f, 7 - q * 2.6f) * (.7f + .3f * sin(q * 9 + j))
            shapes.color = if (j % 2 == 1) 0xFFFFD35C.toInt() else 0xFFFF9FB8.toInt()
            star.rewind()
            for (v in 0..7) {
                val f = if (v % 2 == 1) z * .35f else z
                val x = cos(v * .785f) * f
                val y = sin(v * .785f) * f
                if (v == 0) star.moveTo(x, y) else star.lineTo(x, y)
            }
            g.save()
            g.translate(s / 2 + cos(angle) * radius * 1.5f, s * .42f + sin(angle) * radius)
            g.rotate(Math.toDegrees((q * 3 + j).toDouble()).toFloat())
            g.drawPath(star, shapes)
            g.restore()
        }
    }
}

private val limiters = CHARACTER_FPS.values.filter { it > 0 }.associateWith(::FrameLimiter)

/**
 * The agent's 3D avatar, animated from the pictures the web made of it. `fallback` shows while they load and
 * when there are none. `state` is one of listening, working, needs, stuck, done.
 */
@Composable
internal fun CharacterView(
    api: Api, agent: Agent, state: String, speaking: Boolean, playing: Boolean, modifier: Modifier,
    fallback: @Composable () -> Unit,
) {
    var art by remember(api.baseUrl, agent.id, agent.avatar) { mutableStateOf<CharacterArt?>(null) }
    LaunchedEffect(api.baseUrl, agent.id, agent.avatar) { art = loadCharacter(api, agent) }
    val current = art
    if (current == null) {
        Box(modifier, contentAlignment = Alignment.Center) { fallback() }
        return
    }
    val quality = remember(api, api.appearanceRevision) { api.deviceText("characterQuality") ?: "high" }
    val fps = CHARACTER_FPS[quality] ?: 30
    var visible by remember { mutableStateOf(false) }
    val anim = remember(current) { CharacterAnim(System.nanoTime() / 1e6) }
    val painter = remember(current) { CharacterPainter(current) }
    var frame by remember(current) { mutableLongStateOf(0L) }
    val animate = playing && visible && fps > 0 && ValueAnimator.areAnimatorsEnabled()
    val talking by rememberUpdatedState(speaking)
    LaunchedEffect(anim, state) { anim.setState(state) }
    LaunchedEffect(anim, speaking) { if (speaking) anim.speak() else anim.hush() }
    // The frame clock stops with the activity, so nothing moves in the background.
    LaunchedEffect(anim, animate, fps) {
        if (!animate) return@LaunchedEffect
        val limiter = limiters.getValue(fps)
        while (true) withFrameNanos { nanos ->
            if (limiter.due(nanos)) {
                val time = nanos / 1e6
                anim.step(time, if (talking) .35f + .65f * abs(sin(time / 85)).toFloat() else 0f)
                frame = nanos
            }
        }
    }
    Canvas(modifier.onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }.clipToBounds().graphicsLayer()) {
        val moving = animate && frame != 0L
        drawIntoCanvas {
            if (moving) painter.paint(it.nativeCanvas, size.width.roundToInt(), size.height.roundToInt(), anim, quality == "ultra")
            else painter.still(it.nativeCanvas, size.width.roundToInt(), size.height.roundToInt())
        }
    }
}
