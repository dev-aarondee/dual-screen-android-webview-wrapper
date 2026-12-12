package com.pos.dualscreen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerFinderTest {

    @Test
    fun onlyStorePcAddressesAreLocal() {
        assertTrue(ServerFinder.isLocalServerUrl("http://192.168.8.100:4173"))
        assertTrue(ServerFinder.isLocalServerUrl("https://10.0.0.5:4173/store/x/pos"))
        assertTrue(ServerFinder.isLocalServerUrl("http://172.20.1.2:4173"))
        assertTrue(ServerFinder.isLocalServerUrl("http://store-pc.local:4173"))
        assertTrue(ServerFinder.isLocalServerUrl("http://localhost:4173"))
        assertFalse(ServerFinder.isLocalServerUrl("https://system.caltiger.ai"))
        assertFalse(ServerFinder.isLocalServerUrl("http://172.32.1.2:4173")) // public
        assertFalse(ServerFinder.isLocalServerUrl("http://8.8.8.8"))
        assertFalse(ServerFinder.isLocalServerUrl("about:blank"))
        assertFalse(ServerFinder.isLocalServerUrl(null))
    }

    @Test
    fun httpsStoreAddressBecomesHttpOnTheSamePort() {
        assertEquals("http://192.168.1.101:4173", ServerFinder.httpOrigin("https://192.168.1.101:4173/store/a/pos"))
        // A store address typed without its port means the store server's 4173.
        assertEquals("http://192.168.1.101:4173", ServerFinder.httpOrigin("http://192.168.1.101"))
    }

    @Test
    fun theSamePageOpensOnTheNewServer() {
        assertEquals(
            "http://192.168.1.101:4173/store/abc/kitchen-display?x=1#top",
            ServerFinder.withOrigin("https://192.168.1.100:4173/store/abc/kitchen-display?x=1#top", "http://192.168.1.101:4173"),
        )
        assertEquals("http://192.168.1.101:4173", ServerFinder.withOrigin("http://192.168.1.100:4173", "http://192.168.1.101:4173"))
        assertEquals("http://192.168.1.101:4173?a=1", ServerFinder.withOrigin("http://192.168.1.100:4173?a=1", "http://192.168.1.101:4173"))
    }

    @Test
    fun onlyAStoreServerReplyCounts() {
        assertTrue(ServerFinder.looksLikeStoreServer("""{"closed":false,"reason":null,"license":{"locked":false}}"""))
        assertFalse(ServerFinder.looksLikeStoreServer("<!doctype html><html>router login</html>"))
        assertFalse(ServerFinder.looksLikeStoreServer("""{"ok":true}"""))
    }

    @Test
    fun theWholeWifiIsSearchedNearestTheOldAddressFirst() {
        val hosts = ServerFinder.subnetHosts("192.168.1.57", near = "192.168.1.100")
        assertEquals(253, hosts.size) // .1–.254 without the terminal itself
        assertFalse("192.168.1.57" in hosts)
        assertEquals("192.168.1.100", hosts[0])
        assertEquals(listOf("192.168.1.99", "192.168.1.101"), hosts.subList(1, 3))
        // The old address on another network says nothing about this one.
        assertEquals("192.168.8.1", ServerFinder.subnetHosts("192.168.8.20", near = "192.168.1.100")[0])
        assertTrue(ServerFinder.subnetHosts("not-an-ip").isEmpty())
    }
}
