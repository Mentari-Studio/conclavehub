package dev.conclavehub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class ConnectTest {
    @Test
    fun readsOnlyConclaveHubCodes() {
        assertEquals(PairLink("http://192.168.1.5:3155", "aB3dE6"), parsePairLink("http://192.168.1.5:3155/q/aB3dE6"))
        assertEquals(PairLink("https://pc.example.ts.net/hub", "aB3dE6"), parsePairLink(" https://pc.example.ts.net/hub/q/aB3dE6 "))
        assertNull(parsePairLink("https://example.com"))
        assertNull(parsePairLink("https://example.com/q/short"))
        assertNull(parsePairLink("WIFI:S:home;;"))
    }

    @Test
    fun buildsTheAddressFromWhatWasTyped() {
        assertEquals(listOf("http://192.168.1.5:3155"), ownServerUrls("http", " 192.168.1.5 ", "3155"))
        assertEquals(listOf("http://192.168.1.5:4000"), ownServerUrls("http", "192.168.1.5:4000", "3155"))
        assertEquals(listOf("https://hub.kantor.com", "https://hub.kantor.com:3155"), ownServerUrls("https", "hub.kantor.com", ""))
        assertEquals(listOf("https://hub.kantor.com"), ownServerUrls("http", "https://hub.kantor.com/", "3155"))
        assertEquals(emptyList<String>(), ownServerUrls("http", "not an address", "3155"))
        assertEquals(emptyList<String>(), ownServerUrls("http", "192.168.1.5", "99999"))
    }

    @Test
    fun aProIdIsEnough() {
        val expected = listOf("https://home-1a2b-relay.conclavehub.com", "https://home-1a2b.conclavehub.com")
        assertEquals(expected, proServerUrls("Home-1a2b "))
        assertEquals(expected, proServerUrls("https://home-1a2b-relay.conclavehub.com/"))
        assertEquals(emptyList<String>(), proServerUrls("evil.example/x"))
        assertEquals(emptyList<String>(), proServerUrls(""))
    }

    @Test
    fun searchesTheWholeHomeNetworkButNotItself() {
        val list = neighbours("192.168.1.20")
        assertEquals(253, list.size)
        assertFalse("192.168.1.20" in list)
    }
}
