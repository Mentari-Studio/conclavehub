package dev.conclavehub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UnifiedPushTest {
    @Test
    fun parsesJsonAndPlainTextPayloads() {
        val json = """{"title":"Agent asks","body":"Deploy to staging?","data":{"id":"dec-42"}}""".toByteArray()
        assertEquals(Triple("Agent asks", "Deploy to staging?", "dec-42"), UnifiedPushManager.parsePushPayload(json))

        val plain = "Hello from UnifiedPush".toByteArray()
        assertEquals(Triple("ConclaveHub", "Hello from UnifiedPush", null), UnifiedPushManager.parsePushPayload(plain))

        assertNull(UnifiedPushManager.parsePushPayload("".toByteArray()).third)
    }
}
