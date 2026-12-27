package dev.conclavehub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject

class WorkPagesTest {
    private fun task(id: String, state: String = "done", after: List<String> = emptyList(), reason: String? = null, at: Long = 0) =
        JSONObject().put("id", id).put("title", "Task $id").put("state", state).put("dependsOn", JSONArray(after))
            .put("reason", reason).put("createdAt", at).put("updatedAt", at)

    @Test
    fun taskBoardPutsEveryStateInOneLane() {
        assertEquals(TaskLane.Next, taskLane("blocked"))
        assertEquals(TaskLane.Next, taskLane("queued"))
        assertEquals(TaskLane.Working, taskLane("running"))
        assertEquals(TaskLane.Needs, taskLane("failed"))
        assertEquals(TaskLane.Needs, taskLane("review"))
        assertEquals(TaskLane.Done, taskLane("done"))
        assertEquals(TaskLane.Done, taskLane("cancelled"))
        assertNull(taskLane("unknown"))
    }

    @Test
    fun linkedTasksBecomeOnePlanWithSteps() {
        val plan = planGroups(listOf(task("a", at = 1), task("b", "running", listOf("a"), at = 2), task("c", "queued", listOf("a"), at = 3),
            task("d", "blocked", listOf("b", "c"), at = 4), task("alone", at = 5))).single()
        assertEquals(listOf(listOf("a"), listOf("b", "c"), listOf("d")), plan.layers.map { layer -> layer.map { it.getString("id") } })
        assertEquals("Task a", plan.title)
        assertEquals(1, plan.done)
        // a circle in bad data must not hang the page
        assertEquals(2, planGroups(listOf(task("x", after = listOf("y")), task("y", after = listOf("x")))).single().tasks.size)
    }

    @Test
    fun reasonsAreInPlainWords() {
        val first = task("a", "running")
        assertEquals("Starts after: Task a", plainReason(task("b", "blocked", listOf("a")), mapOf("a" to first)))
        assertEquals("Ran out of time.", plainReason(task("b", "failed", reason = "timeout"), emptyMap()))
        val tried = task("b", "failed", reason = "every CLI in the chain was tried; last: no quota")
        assertEquals("No AI model could take it.", plainReason(tried, emptyMap()))
        assertEquals("No AI model could take it. no quota", plainReason(tried, emptyMap(), full = true))
        assertEquals("", plainReason(task("b", "running"), emptyMap()))
    }

    @Test
    fun monthIsWholeWeeksFromMonday() {
        val december = java.util.Calendar.getInstance().apply { clear(); set(2026, 11, 24) }
        val days = monthDays(december.timeInMillis)
        assertEquals(35, days.size) // 30 November to 3 January
        val first = java.util.Calendar.getInstance().apply { timeInMillis = days.first() }
        assertEquals(30, first.get(java.util.Calendar.DAY_OF_MONTH))
        assertEquals(java.util.Calendar.MONDAY, first.get(java.util.Calendar.DAY_OF_WEEK))
    }

    @Test
    fun railKeepsAPlaceForMoreWhenPagesDoNotFit() {
        assertEquals(10, railFit(10, 460, 46))
        assertEquals(8, railFit(10, 459, 46))
        assertEquals(2, railFit(10, -20, 46))
    }

    @Test
    fun usageReadsTheWeeklyWindowAndFillsQuietDays() {
        val plan = JSONObject("""{"tier":"subscription","remainingPct":90,"windows":[{"id":"fiveHour","remainingPct":90},{"id":"sevenDay","remainingPct":20}]}""")
        assertEquals(20, planLeft(plan))
        assertEquals(60, usageLeft(listOf(plan, JSONObject("""{"tier":"free","remainingPct":100}"""), JSONObject("""{"tier":"free"}"""))))
        assertNull(usageLeft(listOf(JSONObject("""{"tier":"local","remainingPct":100}"""))))
        val day = 86_400_000L
        val stats = JSONObject().put("bucket", "day").put("since", day).put("until", 4 * day)
            .put("series", JSONArray(listOf(JSONObject().put("t", 2 * day).put("tokens", 7))))
        assertEquals(listOf(0, 7, 0, 0), usageBars(stats, 0).map { it.optInt("tokens") })
        assertEquals("1.2M", compactCount(1_234_567))
        assertEquals("3d 4h", untilShort(76 * 3_600_000L, 0))
        assertEquals("<$0.01", costText(0.001))
    }

    @Test
    fun defaultOfficeMatchesWebUnsignedHash() {
        assertEquals("office-06", defaultOffice("mira"))
        assertEquals("office-06", defaultOffice("agent-computer"))
    }

    @Test
    fun stoppedTerminalTakesPriorityOverWorkingStatus() {
        val session = SessionInfo("id", "Work", "agent", "busy", true, "/workspace")
        assertEquals("working", session.state)
        assertEquals("stopped", session.copy(stopped = true).state)
        assertEquals("idle", session.copy(status = "idle", isWorking = false).state)
    }

    @Test
    fun liveRoomTilesFillTheRoom() {
        // The numbers of the web's galleryLayout, gridPageSize and focusSideFit (test/live-room-logic.test.ts).
        assertEquals(1, galleryLayout(1, 1200f, 600f, 10f).cols)
        assertEquals(4, galleryLayout(10, 1100f, 520f, 10f).cols)
        assertEquals(10, gridPageSize(10, 1100f, 520f, 10f, false))
        assertEquals(4, gridPageSize(10, 1100f, 340f, 10f, false))
        assertEquals(4, gridPageSize(6, 380f, 560f, 10f, true))
        assertEquals(1, gridPageSize(1, 100f, 50f, 10f, true))
        assertEquals(FocusFit(1, 3, 769f), focusSideFit(9, 1100f, 560f, 8f, 2).let { it.copy(camera = kotlin.math.floor(it.camera)) })
        assertEquals(RoomMood.Offline, roomMood(false, false, false, null, true, true))
        assertEquals(RoomMood.Needs, roomMood(true, true, true, null, false, false))
        assertEquals("Opus 5.5", modelLabel("claude-opus-5-5"))
        assertEquals("gpt-5", modelLabel("gpt-5"))
        assertEquals(listOf("34s", "1:34", "1:02:05"), listOf(34_000L, 94_000L, 3_725_000L).map(::stepClock))
        assertEquals(listOf("Terminal", "Browsing", "Speaking", "My tool"), listOf("Bash", "mcp__x__web_search", "mcp__x__say", "my_tool").map { toolLabel(it) })
        assertEquals(listOf("Halo tim.", "Tes lulus!", "code block"), speechLines("a", "Halo **tim**. Tes lulus!\n```\nx. y.\n```").map { it.text })
    }

    @Test
    fun onlyRealMentionsOfTheReaderStandOut() {
        val people = Mentions(setOf("alex", "builder", "here"), setOf("alex", "here"))
        assertEquals(true, people.callsMe("hi @Alex, look"))
        assertEquals(true, people.callsMe("@here please"))
        assertEquals(false, people.callsMe("@Builder do it"))
        assertEquals(false, people.callsMe("mail me at bob@alex.com"))
    }
}
