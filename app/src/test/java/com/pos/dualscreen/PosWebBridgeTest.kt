package com.pos.dualscreen

import org.junit.Assert.assertEquals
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
