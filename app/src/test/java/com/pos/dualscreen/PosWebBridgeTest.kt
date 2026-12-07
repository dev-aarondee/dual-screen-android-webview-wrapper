package com.pos.dualscreen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PosWebBridgeTest {

    @Test fun originOfKeepsSchemeHostAndOddPort() {
        assertEquals("https://system.caltiger.ai", PosWebBridge.originOf("https://system.caltiger.ai/store/abc/pos?x=1"))
        assertEquals("https://system.caltiger.ai", PosWebBridge.originOf("HTTPS://System.Caltiger.ai:443/"))
        assertEquals("http://192.168.1.20:5173", PosWebBridge.originOf("http://192.168.1.20:5173/store/x"))
        assertEquals("http://localhost", PosWebBridge.originOf("http://localhost:80"))
    }

    @Test fun originOfRefusesNonWebUrls() {
        assertNull(PosWebBridge.originOf("about:blank"))
        assertNull(PosWebBridge.originOf("file:///sdcard/x.html"))
        assertNull(PosWebBridge.originOf("javascript:alert(1)"))
        assertNull(PosWebBridge.originOf("not a url"))
        assertNull(PosWebBridge.originOf(""))
    }

    @Test fun posOwnPagesOpenInsideTheApp() {
        val pos = "https://system.caltiger.ai"
        // Settings → Open kitchen display (window.open, new tab) stays signed in, in the app.
        assertTrue(PosWebBridge.opensInApp("https://system.caltiger.ai/store/abc/kitchen-display", pos))
        assertTrue(PosWebBridge.opensInApp("https://System.Caltiger.ai:443/shop/x", "$pos/store/abc/pos"))
        assertTrue(PosWebBridge.opensInApp("http://192.168.137.1:4173/store/x/kitchen-display", "http://192.168.137.1:4173"))
        // Other sites, other ports and non-web links still leave the app.
        assertFalse(PosWebBridge.opensInApp("https://maps.google.com/?q=x", pos))
        assertFalse(PosWebBridge.opensInApp("http://system.caltiger.ai/store/abc/kitchen-display", pos))
        assertFalse(PosWebBridge.opensInApp("http://192.168.137.1:3000/", "http://192.168.137.1:4173"))
        assertFalse(PosWebBridge.opensInApp("about:blank", pos))
        assertFalse(PosWebBridge.opensInApp("javascript:alert(1)", pos))
    }

    @Test fun safeFileNameDropsPathsAndReservedCharacters() {
        assertEquals("sales.csv", PosWebBridge.safeFileName("../../etc/sales.csv"))
        assertEquals("x.pdf", PosWebBridge.safeFileName("C:\\Users\\x.pdf"))
        assertEquals("Z-read _1_.pdf", PosWebBridge.safeFileName("Z-read <1>.pdf"))
        assertEquals("download", PosWebBridge.safeFileName("  "))
        assertEquals("download", PosWebBridge.safeFileName("..."))
        assertEquals(120, PosWebBridge.safeFileName("a".repeat(300)).length)
    }

    @Test fun jobNameIsPlainText() {
        assertEquals("Payslip Juan 2026-11", PosWebBridge.jobName("Payslip — Juan / 2026-11"))
        assertEquals("Ultra POS", PosWebBridge.jobName(""))
    }

    @Test fun shareShimTalksToTheChannel() {
        assertTrue(PosWebBridge.SHARE_SHIM.contains("window.UltraPosAndroid"))
        assertTrue(PosWebBridge.SHARE_SHIM.contains("cmd: 'share'"))
    }

    @Test fun serialMatchesWebNfcShape() {
        assertEquals("04:a1:0f:ff", NfcBridge.serialOf(byteArrayOf(0x04, 0xa1.toByte(), 0x0f, 0xff.toByte())))
        assertEquals("", NfcBridge.serialOf(ByteArray(0)))
    }
}
