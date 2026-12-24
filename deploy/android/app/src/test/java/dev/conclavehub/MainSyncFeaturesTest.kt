package dev.conclavehub

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MainSyncFeaturesTest {
    @Test
    fun darkThemeResolutionRespectsModeAndSystem() {
        assertFalse(resolveDarkTheme("light", systemDark = true))
        assertFalse(resolveDarkTheme(null, systemDark = true))
        assertTrue(resolveDarkTheme("dark", systemDark = false))
        assertTrue(resolveDarkTheme("system", systemDark = true))
        assertFalse(resolveDarkTheme("system", systemDark = false))
    }

    @Test
    fun nonAdminSeesOnlyMemberDestinationsAndSettingsTabs() {
        assertEquals(listOf(Destination.Activity, Destination.Settings), visibleDestinations(admin = false))
        assertEquals(Destination.entries, visibleDestinations(admin = true))
        assertEquals(listOf("Your profile", "Appearance", "Notifications", "App updates"), visibleSettingsTabs(admin = false))
        assertTrue("Appearance" in visibleSettingsTabs(admin = true))
    }

    @Test
    fun channelAndWorkspaceFlagsParseReadOnlyPrivateAndMembersWake() {
        val ws = Parse.workspace(JSONObject().apply {
            put("id", "ws-1")
            put("name", "Alpha")
            put("agents", JSONArray(listOf("a1")))
            put("membersWakeAgents", true)
        })
        assertTrue(ws.membersWakeAgents)

        val channelsJson = JSONObject().apply {
            put("channels", JSONArray().apply {
                put(JSONObject().put("id", "ann").put("name", "announcements").put("readOnly", true).put("private", true))
            })
            put("dms", JSONArray())
        }.toString()
        val ch = Parse.channels(channelsJson).single()
        assertTrue(ch.readOnly)
        assertTrue(ch.private)
    }

    @Test
    fun broadcastMentionsNotifyHumansInChannels() {
        val msg = Message(
            id = "m1", ts = 10L, channel = "general", thread = null, authorName = "Alex", authorKind = "human",
            text = "Heads up @channel deploy soon", files = emptyList(), replies = 0, authorId = "alex",
            deleted = false, pinned = false, editedAt = 0L, history = emptyList(), reactions = emptyMap(),
            taskId = null, priority = null, requestAck = false, acks = emptyList(), replyAuthors = emptyList(), repliesLastTs = 0L,
        )
        assertTrue(notifyMessage(msg, "sam", here = false, dnd = false, muted = false, level = "mentions", keywords = emptyList()))
        assertTrue(notifyMessage(msg.copy(text = "ping @here"), "sam", here = false, dnd = false, muted = false, level = "mentions", keywords = emptyList()))
        assertTrue(notifyMessage(msg.copy(text = "ping @all"), "sam", here = false, dnd = false, muted = false, level = "mentions", keywords = emptyList()))
        assertFalse(notifyMessage(msg.copy(text = "ping @all"), "alex", here = false, dnd = false, muted = false, level = "mentions", keywords = emptyList()))
    }

    @Test
    fun customEmojiParsingAndLookupWork() {
        val names = parseCustomEmojiNames("""[{"name":"shipit"},{"name":"party_parrot"}]""")
        assertEquals(setOf("shipit", "party_parrot"), names)
        val state = CustomEmojiState(api = null, names = names)
        assertEquals("shipit", state.customNameOf(":shipit:"))
        assertNull(state.customNameOf(":unknown:"))
        assertNull(state.customNameOf("🚀"))
    }

    @Test
    fun threadSummariesAndRecapTrackLiveWorkTestsAndHtmlPreview() {
        val origin = JSONObject().put("workspace", "ws1").put("channel", "general").put("thread", "root1")
        val t1 = JSONObject().apply {
            put("id", "t1"); put("from", "lead"); put("to", "dev1"); put("title", "Build UI")
            put("state", "running"); put("workerSessionId", "sess-1"); put("createdAt", 1000L); put("updatedAt", 61_000L)
            put("origin", origin)
        }
        val t2 = JSONObject().apply {
            put("id", "t2"); put("from", "lead"); put("to", "dev2"); put("title", "Write tests")
            put("state", "done"); put("createdAt", 2000L); put("endedAt", 122_000L); put("origin", origin)
            put("result", JSONObject().apply {
                put("summary", "All green")
                put("files", JSONArray(listOf("docs/about.html", "dist/index.html", "src/app.ts")))
                put("evidence", JSONArray(listOf("Tests: 4 passed, 1 skipped")))
            })
        }
        val live = computeThreadSummaries(listOf(t1, t2), waiting = setOf("sess-1"))
        val summary = live[threadKey("ws1", "general", "root1")]
        assertNotNull(summary)
        summary!!
        assertTrue(summary.live)
        assertTrue(summary.needs)
        assertEquals(1, summary.open)
        assertEquals(1, summary.done)
        assertEquals("needs", summary.agents.first { it.id == "dev1" }.state)
        assertEquals("working", summary.agents.first { it.id == "lead" }.state)

        // When t1 completes, recap picks index.html and sums test results
        val t1Done = JSONObject(t1.toString()).put("state", "done").put("endedAt", 180_000L)
            .put("result", JSONObject().put("summary", "Built page").put("evidence", JSONArray(listOf("Tests: 2 passed, 1 failed"))))
        val endedSummary = computeThreadSummaries(listOf(t1Done, t2), waiting = emptySet())[threadKey("ws1", "general", "root1")]!!
        assertFalse(endedSummary.live)
        val recap = computeThreadRecap(endedSummary)
        assertEquals("dist/index.html", recap.page)
        assertEquals(6L, recap.tests?.passed)
        assertEquals(1L, recap.tests?.failed)
        assertEquals(1L, recap.tests?.skipped)
        assertEquals("2 min", formatElapsedMin(120_000L))
        assertEquals("1 h 5 min", formatElapsedMin(65 * 60_000L))
    }

    @Test
    fun roomSessionsPreferRunningWorkerAndCellStageSwitchesOnWatch() {
        val chat = mapOf("dev1" to SessionInfo("chat-1", "Dev1", "claude", "idle", false, ""))
        val tasks = listOf(
            JSONObject().put("to", "dev1").put("state", "running").put("workerSessionId", "work-1").put("createdAt", 10L),
        )
        val merged = computeRoomSessions(tasks, chat)
        assertEquals("work-1", merged["dev1"]?.id)

        val liveStage = computeCellStage("dev1", null, merged["dev1"], watching = true)
        assertEquals("live", liveStage?.kind)
        assertEquals("work-1", liveStage?.sessionId)

        val feedData = JSONObject().put("sessionId", "work-1").put("active", JSONObject()
            .put("screen", JSONObject().put("kind", "editor").put("file", "App.kt")))
        val editorStage = computeCellStage("dev1", feedData, merged["dev1"], watching = false)
        assertEquals("editor", editorStage?.kind)
    }

    @Test
    fun threadDiscussionParsesStateAndHandlesNull() {
        assertNull(parseThreadDiscussion("null"))
        val d = parseThreadDiscussion("""{"topic":"API design","participants":["a","b"],"rounds":2,"round":1,"current":"a","phase":"turns"}""")
        assertNotNull(d)
        assertEquals("API design", d!!.topic)
        assertEquals(listOf("a", "b"), d.participants)
        assertEquals("turns", d.phase)
        assertEquals("a", d.current)
    }
}
