package dev.conclavehub

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.PI
import kotlin.random.Random

/**
 * The animation of the web's `character/player.js`, without the drawing (CharacterView.kt). Names and numbers
 * follow that file, so a change there can be carried over line by line.
 */
internal const val CHARACTER_SIZE = 400f
private const val TR = 8
private const val YAW = .065

/** Frames a second for the device setting "characterQuality"; 0 is a still picture. */
internal val CHARACTER_FPS = mapOf("ultra" to 60, "high" to 30, "medium" to 15, "low" to 5, "avatar" to 0)

/** A rectangle of the layout: x, y, width, height in the sheet, then where it goes; all in layout units. */
internal typealias SheetPart = FloatArray

internal class Head(val f: SheetPart?, val k: SheetPart?, val b: SheetPart?, val e: Map<String, SheetPart?>, val m: List<SheetPart?>)

internal class Arm(val rest: SheetPart?, val enter: Map<String, List<SheetPart?>>, val loop: Map<String, List<SheetPart?>>)

internal class CharacterLayout(val scale: Float, val body: SheetPart?, val desk: SheetPart?, val lap: SheetPart?, val heads: List<Head>, val arm: List<Arm>) {
    companion object {
        fun parse(o: JSONObject): CharacterLayout {
            fun part(v: Any?): SheetPart? = (v as? JSONArray)?.let { a -> FloatArray(6) { a.getDouble(it).toFloat() } }
            fun parts(a: JSONArray) = (0 until a.length()).map { part(a.get(it)) }
            val heads = o.getJSONArray("heads").objects { h ->
                val e = h.getJSONObject("e")
                Head(part(h.opt("f")), part(h.opt("k")), part(h.opt("b")),
                    e.keys().asSequence().associateWith { part(e.opt(it)) }, parts(h.getJSONArray("m")))
            }
            val arm = o.getJSONArray("arm").objects { a ->
                val loops = a.keys().asSequence().filter { it != "rest" && !it.endsWith("0") }.toList()
                Arm(parts(a.getJSONArray("rest"))[0],
                    loops.associateWith { parts(a.getJSONArray(it + "0")) }, loops.associateWith { parts(a.getJSONArray(it)) })
            }
            require(heads.size == 16 && arm.size == 2) { "Unknown character layout" }
            return CharacterLayout(o.optDouble("scale", 1.0).toFloat(), part(o.opt("body")), part(o.opt("desk")), part(o.opt("lap")), heads, arm)
        }
    }
}

/** Where `part`, shrunk by `pad` on each side, is in a sheet of `scale` pixels per unit, and where it goes. */
internal fun spriteRects(part: SheetPart, scale: Float, pad: Float, dx: Float, dy: Float, src: IntArray, dst: FloatArray) {
    val w = part[2] - 2 * pad
    val h = part[3] - 2 * pad
    src[0] = ((part[0] + pad) * scale).roundToInt()
    src[1] = ((part[1] + pad) * scale).roundToInt()
    src[2] = ((part[0] + pad + w) * scale).roundToInt()
    src[3] = ((part[1] + pad + h) * scale).roundToInt()
    dst[0] = part[4] + pad + dx
    dst[1] = part[5] + pad + dy
    dst[2] = dst[0] + w
    dst[3] = dst[1] + h
}

/** The largest power of two to decode a picture at so that it stays within `limit` bytes. */
internal fun sampleSize(width: Int, height: Int, limit: Long = 8L shl 20): Int {
    var sample = 1
    while ((width / sample).toLong() * (height / sample) * 4 > limit) sample *= 2
    return sample
}

/** One for all tiles of a rate, so they redraw on the same screen frame. */
internal class FrameLimiter(fps: Int) {
    private val gap = 1000.0 / fps
    private var next = 0.0
    private var seen = -1L
    private var answer = false

    fun due(nanos: Long): Boolean {
        if (nanos == seen) return answer
        seen = nanos
        val now = nanos / 1e6
        answer = now + 1 >= next
        if (answer) {
            if (next < now - gap) next = now
            next += gap
        }
        return answer
    }
}

internal class Sp(private val k: Float, private val d: Float) {
    var v = 0f
    var t = 0f
    var s = 0f
    fun step(dt: Float) {
        s += ((t - v) * k - s * d) * dt
        v += s * dt
    }
}

internal class ArmState {
    var k = ""
    var f = 0f
}

internal class CharacterAnim(start: Double, private val random: Random = Random.Default) {
    private fun rnd(a: Double, b: Double) = a + random.nextDouble() * (b - a)

    var now = start
        private set
    val bp = rnd(4.0, 5.4)
    val ph = rnd(0.0, 5.0)
    val roll = Sp(55f, 9f)
    val yaw = Sp(70f, 14f)
    val py = Sp(120f, 14f)
    val sq = Sp(140f, 12f)
    val hair = Sp(38f, 5f)
    val brow = Sp(150f, 16f)
    val lap = Sp(90f, 14f)
    val pit = Sp(60f, 13f)
    private val springs = listOf(roll, yaw, py, sq, brow, lap, pit)
    val arm = listOf(ArmState(), ArmState())
    val want = arrayOf("", "")
    private var blink = start / 1000 + rnd(1.0, 4.0)
    private var gz = "c"
    var ev = "c"
        private set
    var mo = 0
        private set
    var hop = 0f
        private set
    private var voiceOpen = 0f
    private var moT = 0.0
    private var eyeOv = ""
    private var eyeT = 0.0
    private var nextLook = start / 1000 + rnd(1.0, 4.0)
    var base = "listening"
        private set
    private var talk = false
    private var target: Pair<Float, Float>? = null
    private var nod = 0.0
    private var hopAt = 0.0
    var sparkT = 0.0
        private set
    private var typeAt = 0.0
    private var doneAt = 0.0

    fun setState(state: String) {
        base = state
        want[0] = ""
        want[1] = ""
        pit.t = 0f
        lap.t = 0f
        roll.t = 0f
        typeAt = 0.0
        doneAt = 0.0
        when (state) {
            "working" -> {
                lap.t = 1f
                pit.t = 1f
                typeAt = now + 350
            }
            "needs" -> {
                want[1] = "up"
                brow.s += 6
            }
            "stuck" -> {
                want[0] = "chin"
                roll.t = -.12f
            }
            "done" -> {
                want[0] = "cheer"
                want[1] = "cheer"
                hopAt = now
                sparkT = now
                doneAt = now + 2600
            }
        }
        if (talk && state != "needs" && state != "working") want[1] = "talk"
    }

    fun speak() {
        talk = true
        nod = if (now == 0.0) 1.0 else now
        eyeT = 0.0
        if (base != "needs" && base != "working") want[1] = "talk"
    }

    fun hush() {
        if (!talk) return
        talk = false
        if (want[1] == "talk") want[1] = ""
        sq.s -= .4f
        eyeOv = "y"
        eyeT = now + 420
    }

    fun lookAt(x: Float = 0f, y: Float = 0f) {
        target = if (x != 0f || y != 0f) x to y else null
        yaw.t = x.coerceIn(-1f, 1f) * .34f
    }

    fun nod() {
        nod = if (now == 0.0) 1.0 else now
    }

    /** Moves to `time` (ms). `mouthLevel` is how open the voice holds the mouth, 0..1, when something measures it. */
    fun step(time: Double, mouthLevel: Float? = null) {
        val dt = ((time - now) / 1000).coerceIn(0.0, .4).toFloat()
        now = time
        val s = now / 1000
        if (typeAt > 0 && now >= typeAt) {
            typeAt = 0.0
            want[0] = "type"
            want[1] = "type"
        }
        if (doneAt > 0 && now >= doneAt) setState("listening")
        // causes
        if (now > eyeT) eyeOv = ""
        if (s > nextLook) {
            nextLook = s + rnd(2.2, 6.0)
            gz = when (base) {
                "stuck" -> if (random.nextDouble() < .7) "u" else "l"
                "working" -> if (random.nextDouble() < .8) "d" else "c"
                else -> "c"
            }
        }
        var eyes = gz
        target?.let { (x, y) -> eyes = if (abs(x) > .4f) (if (x < 0) "l" else "r") else if (y > 0) "d" else "u" }
        if (base == "done") eyes = "y"
        else if (eyeOv.isNotEmpty()) eyes = eyeOv
        else if (s > blink) {
            val q = s - blink
            eyes = if (q < .045 || q > .11) "h" else "x"
            if (q > .16) blink = s + if (random.nextDouble() < .15) .12 else rnd(4.0, 6.0)
        }
        ev = eyes
        if (talk) {
            if (s > moT) {
                moT = s + rnd(.16, .28)
                val q = random.nextDouble()
                mo = if (q < .14) 0 else if (q < .45) 1 else if (q < .8) 2 else 3
                if (random.nextDouble() < .22) {
                    roll.s += rnd(-.55, .55).toFloat()
                    py.s += rnd(2.0, 7.0).toFloat()
                    sq.s += .22f
                }
                if (random.nextDouble() < .1) brow.s += rnd(2.0, 5.0).toFloat()
            }
        } else mo = if (eyeOv == "y" || base == "done") 3 else if (base == "stuck" || base == "needs") 1 else 0
        if (mouthLevel != null) {
            val speed = if (mouthLevel > voiceOpen) 26 else 12
            voiceOpen += (mouthLevel - voiceOpen) * minOf(1f, dt * speed)
            mo = (voiceOpen * 3).roundToInt()
        } else voiceOpen = 0f
        if (nod > 0) {
            val q = (now - nod) / 1000
            py.t = if (q < .7) (sin(q / .7 * 2 * PI) * 5).toFloat() else 0f
            if (q > .75) nod = 0.0
        }
        hop = 0f
        if (base == "done") {
            val q = (now - hopAt) / 1000
            if (q < 1.8) hop = (abs(sin(q * 5.2)) * 15 * (1 - q / 2)).toFloat()
        }
        yaw.t = (floor(yaw.t / YAW + .5) * YAW).toFloat() // rest on a drawn angle, so blending only shows while moving
        var q = maxOf(1, (dt * 60).roundToInt())
        val e = dt / q
        while (q-- > 0) {
            for (spring in springs) spring.step(e)
            hair.t = roll.v * .9f + yaw.v * .12f
            hair.step(e)
        }
        brow.t = 0f
        // arms: go back to rest before a new pose
        arm.forEachIndexed { i, m ->
            if (m.k != want[i]) {
                m.f -= dt * 36
                if (m.f <= 0) {
                    m.f = 0f
                    m.k = want[i]
                }
            } else if (m.k.isNotEmpty()) {
                m.f += dt * (if (m.f < TR) 36 else if (m.k == "type") 24 else if (m.k == "chin") 4 else 16)
            }
            if (m.k.isNotEmpty() && m.f >= TR && m.k != want[i]) m.f = minOf(m.f, TR.toFloat())
        }
    }

    /** How far the head is turned, in drawn angles from the left-most one. */
    val turn get() = (6 + yaw.v / YAW).toFloat()

    val head get() = if (pit.v > .2f) minOf(15, 12 + ceil((pit.v - .05f) * 3).toInt()) else turn.roundToInt().coerceIn(0, 12)

    fun armPart(layout: CharacterLayout, i: Int): SheetPart? {
        val m = arm[i]
        val a = layout.arm[i]
        if (m.k.isEmpty()) return a.rest
        if (m.f < TR) return a.enter[m.k]?.get(maxOf(0, m.f.toInt()))
        val frames = a.loop[m.k] ?: return a.rest
        return frames[floor(m.f - TR + if (m.k == "type") i * 3 else 0).toInt() % frames.size]
    }
}
