package dev.conclavehub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CharacterPreviewTest {
    @Test
    fun previewFrameReadsUnsignedRevisionAndJpegOffset() {
        val packet = byteArrayOf(4) + "mira".encodeToByteArray() +
            byteArrayOf(0x81.toByte(), 0x23, 0x45, 0x67) + jpeg
        assertEquals(PreviewFrame("mira", 0x81234567L, 9), parsePreviewFrame(packet))
        assertEquals(PreviewFrame("mira", 0L, 9), parsePreviewFrame(frame("mira", jpeg)))
    }

    @Test
    fun previewFrameRejectsTruncatedInvalidAndOversizePackets() {
        assertNull(parsePreviewFrame(byteArrayOf()))
        assertNull(parsePreviewFrame(byteArrayOf(0) + ByteArray(4) + jpeg))
        assertNull(parsePreviewFrame(byteArrayOf(255.toByte(), 1) + jpeg))
        assertNull(parsePreviewFrame(frame("Mi ra", jpeg)))
        assertNull(parsePreviewFrame(frame("mira", jpeg.copyOf(3))))
        assertNull(parsePreviewFrame(frame("mira", ByteArray(4))))
        assertNull(parsePreviewFrame(frame("mira", jpeg.take(2).toByteArray() + ByteArray(32765) + jpeg.takeLast(2).toByteArray())))
    }

    private fun frame(id: String, payload: ByteArray) = byteArrayOf(id.length.toByte()) + id.encodeToByteArray() + ByteArray(4) + payload
    private val jpeg = byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xd9.toByte())
}
