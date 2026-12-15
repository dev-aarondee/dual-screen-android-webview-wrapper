package com.pos.dualscreen

import com.pos.dualscreen.AppUpdater.Asset
import com.pos.dualscreen.AppUpdater.Release
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdaterTest {
    private fun apk(tag: String, digest: String? = null, draft: Boolean = false, prerelease: Boolean = false) =
        Release(tag, draft, prerelease, listOf(Asset("ultrapos-$tag.apk", "https://x/$tag.apk", 30, digest)))

    @Test
    fun versionsCompareAsNumbers() {
        assertTrue(AppUpdater.compareVersions("1.0.10", "1.0.9") > 0)
        assertEquals(0, AppUpdater.compareVersions("v1.0.14", "1.0.14"))
        assertTrue(AppUpdater.compareVersions("1.0.14", "1.1.0") < 0)
        assertNull(AppUpdater.parseVersion("desktop-v1.0.7"))
    }

    @Test
    fun picksNewestAndroidApkOnly() {
        val latest = AppUpdater.pickLatest(
            listOf(
                Release("desktop-v1.0.30", false, false, listOf(Asset("UltraPOS-Setup-1.0.30.exe", "https://x/a.exe", 1, null))),
                apk("v1.0.20", draft = true),
                apk("v1.0.19", prerelease = true),
                Release("v1.0.18", false, false, emptyList()),
                apk("v1.0.9"),
                apk("v1.0.14", digest = "sha256:" + "AB".repeat(32)),
            )
        )!!
        assertEquals("1.0.14", latest.version)
        assertEquals("ultrapos-v1.0.14.apk", latest.name)
        assertEquals("ab".repeat(32), latest.sha256)
    }

    @Test
    fun nothingToPick() {
        assertNull(AppUpdater.pickLatest(emptyList()))
        assertNull(AppUpdater.pickLatest(listOf(Release("desktop-v1.0.7", false, false, emptyList()))))
    }
}
