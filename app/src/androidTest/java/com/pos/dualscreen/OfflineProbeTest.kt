package com.pos.dualscreen

import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Not a pass/fail test: opens the real app on the POS and logs (tag SWPROBE) whether the POS's
 * service worker — which keeps the app's files, product photos and the store logo for offline
 * use — gets installed and takes over inside this WebView, and how long it takes.
 * Run by .github/workflows/emulator-probe.yml.
 */
@RunWith(AndroidJUnit4::class)
class OfflineProbeTest {

    private val probeJs = """
        (async () => {
          const out = { url: location.href, ua: navigator.userAgent.replace(/.*(Chrome\/[\d.]+).*/, '$1') };
          out.sw = 'serviceWorker' in navigator;
          if (out.sw) {
            const r = await navigator.serviceWorker.getRegistration();
            out.reg = !!r;
            if (r) {
              out.active = r.active && r.active.state;
              out.installing = r.installing && r.installing.state;
              out.waiting = r.waiting && r.waiting.state;
            }
            out.controller = !!navigator.serviceWorker.controller;
          }
          try {
            const keys = await caches.keys();
            out.caches = {};
            for (const k of keys) out.caches[k] = (await (await caches.open(k)).keys()).length;
          } catch (e) { out.cachesError = String(e); }
          try { const est = await navigator.storage.estimate(); out.usedMB = Math.round(est.usage / 1e5) / 10; } catch (e) {}
          return JSON.stringify(out);
        })()
    """.trimIndent()

    @Test
    fun serviceWorkerTakesOver() {
        val instr = InstrumentationRegistry.getInstrumentation()
        Log.i(TAG, "WebView package: ${WebView.getCurrentWebViewPackage()?.let { "${it.packageName} ${it.versionName}" }}")
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val start = System.currentTimeMillis()
            var reloaded = false
            while (System.currentTimeMillis() - start < 6 * 60_000) {
                Thread.sleep(10_000)
                val result = AtomicReference<String>("no webview")
                val done = CountDownLatch(1)
                scenario.onActivity { activity ->
                    val web = findWebViews(activity.window.decorView).firstOrNull()
                    if (web == null) { done.countDown(); return@onActivity }
                    // evaluateJavascript can't await a promise: stash it, read it on the next round.
                    web.evaluateJavascript("window.__probe = null; $probeJs.then(v => window.__probe = v)", null)
                    web.postDelayed({
                        web.evaluateJavascript("window.__probe") { v -> result.set(v); done.countDown() }
                    }, 1500)
                }
                done.await(10, TimeUnit.SECONDS)
                val secs = (System.currentTimeMillis() - start) / 1000
                Log.i(TAG, "t=${secs}s ${result.get()}")
                // Once the worker is active, reload once: from then on it should be in control.
                if (!reloaded && result.get().contains("\\\"active\\\":\\\"activated\\\"")) {
                    reloaded = true
                    scenario.onActivity { a -> findWebViews(a.window.decorView).firstOrNull()?.reload() }
                    Log.i(TAG, "reloaded after activation")
                }
            }
        }
        instr.waitForIdleSync()
    }

    private fun findWebViews(v: View): List<WebView> = when (v) {
        is WebView -> listOf(v)
        is ViewGroup -> (0 until v.childCount).flatMap { findWebViews(v.getChildAt(it)) }
        else -> emptyList()
    }

    companion object { const val TAG = "SWPROBE" }
}
