package dev.conclavehub

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import kotlin.random.Random

class CharacterPlayerTest {
    private fun part(x: Int) = JSONArray(listOf(x, 0, 10, 10, -5.5, 20))
    private fun frames(n: Int) = JSONArray(List(n) { if (it == 0) JSONObject.NULL else part(it) })
    private fun arm(vararg loops: Pair<String, Int>) = JSONObject().put("rest", JSONArray(listOf(part(99)))).also { o ->
        loops.forEach { (name, n) -> o.put(name + "0", frames(8)).put(name, frames(n)) }
    }
    private val layout = CharacterLayout.parse(JSONObject()
        .put("scale", .375).put("body", part(1)).put("desk", JSONObject.NULL).put("lap", JSONObject.NULL)
        .put("heads", JSONArray(List(16) {
            JSONObject().put("f", part(it)).put("k", JSONObject.NULL).put("b", JSONObject.NULL)
                .put("e", JSONObject().put("x", part(2)).put("h", JSONObject.NULL))
                .put("m", JSONArray(List(4) { JSONObject.NULL }))
        }))
        .put("arm", JSONArray(listOf(arm("type" to 8, "cheer" to 10, "chin" to 6), arm("talk" to 12, "type" to 8, "up" to 10, "cheer" to 10)))))

    private fun CharacterAnim.run(seconds: Double, level: Float? = null, each: () -> Unit = {}) =
        repeat((seconds * 30).toInt()) { step(now + 1000.0 / 30, level); each() }

    @Test fun parsesLayoutWithEmptyParts() {
        assertEquals(.375f, layout.scale)
        assertNull(layout.desk)
        assertNull(layout.heads[0].k)
        assertNull(layout.heads[0].m[3])
        assertNull(layout.arm[1].loop.getValue("talk")[0])
        assertEquals(-5.5f, layout.body!![4])
        assertEquals(setOf("talk", "type", "up", "cheer"), layout.arm[1].enter.keys)
    }

    @Test fun statesMoveArmsAndSprings() {
        val a = CharacterAnim(1000.0, Random(1))
        assertEquals(99f, a.armPart(layout, 0)!![0])
        a.setState("working")
        a.run(2.0)
        assertEquals("type", a.arm[0].k)
        assertTrue(a.lap.v > .9f && a.head >= 13)
        a.setState("needs")
        a.run(2.0)
        assertEquals("", a.arm[0].k)
        assertEquals("up", a.arm[1].k)
        a.setState("done")
        a.run(3.0)
        assertEquals("listening", a.base)
    }

    @Test fun speakingOpensTheMouthAndHushCloses() {
        val a = CharacterAnim(1000.0, Random(2))
        a.speak()
        a.run(1.0, 1f)
        assertEquals(3, a.mo)
        assertEquals("talk", a.arm[1].k)
        a.hush()
        a.run(1.0, 0f)
        assertEquals(0, a.mo)
        assertEquals("", a.arm[1].k)
    }

    @Test fun blinksWithinSixSeconds() {
        val a = CharacterAnim(1000.0, Random(3))
        val seen = mutableSetOf<String>()
        a.run(6.0) { seen += a.ev }
        assertTrue(seen.containsAll(listOf("c", "h", "x")))
    }

    @Test fun scalesSourceRectangles() {
        val src = IntArray(4)
        val dst = FloatArray(4)
        spriteRects(floatArrayOf(200f, 400f, 80f, 40f, -10f, 30f), .5f, 2f, 0f, 1f, src, dst)
        assertArrayEquals(intArrayOf(101, 201, 139, 219), src)
        assertArrayEquals(floatArrayOf(-8f, 33f, 68f, 69f), dst, 0f)
        assertEquals(1, sampleSize(768, 500))
        assertEquals(2, sampleSize(2048, 4096))
    }

    @Test fun holdsThirtyFramesASecond() {
        for (hz in listOf(60, 90, 120)) {
            val limiter = FrameLimiter(30)
            val drawn = (0 until hz * 10).count {
                val t = 5_000_000_000L + it * 1_000_000_000L / hz
                val due = limiter.due(t)
                assertEquals(due, limiter.due(t)) // every tile of a frame gets the same answer
                due
            }
            assertTrue("$hz Hz drew $drawn", drawn in 299..301)
        }
    }
}
