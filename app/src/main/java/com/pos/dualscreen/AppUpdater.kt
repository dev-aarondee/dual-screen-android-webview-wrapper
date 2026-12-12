package com.pos.dualscreen

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import org.json.JSONArray
import java.io.File
import java.io.FileInputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * "Update to latest version" (Settings, opened by tapping the top-left corner 5 times).
 *
 * The APKs are GitHub releases tagged v<version> with an asset like ultrapos-v1.0.15.apk, all
 * signed with the same key, so one installs over the other and keeps the app's settings.
 * check() finds the newest; download() saves it to the app's cache (reused if a verified copy
 * is already there, so a second try doesn't download 30 MB again) and checks its size and, when
 * GitHub gives one, its SHA-256; install() hands it to Android's PackageInstaller, which shows
 * its own "Update this app?" confirm. [UpdateReceiver] reopens the app once it is replaced.
 */
object AppUpdater {
    private const val TAG = "AppUpdater"
    const val REPO = "dev-aarondee/dual-screen-android-webview-wrapper"
    const val ACTION_INSTALL_STATUS = "com.pos.dualscreen.UPDATE_INSTALL_STATUS"

    data class Asset(val name: String, val url: String, val size: Long, val digest: String?)
    data class Release(val tag: String, val draft: Boolean, val prerelease: Boolean, val assets: List<Asset>)
    data class Latest(val version: String, val url: String, val name: String, val size: Long, val sha256: String?)

    enum class Phase { IDLE, CHECKING, CURRENT, AVAILABLE, DOWNLOADING, READY, INSTALLING, ERROR }

    data class State(
        val phase: Phase = Phase.IDLE,
        val latest: Latest? = null,
        val received: Long = 0,
        val total: Long = 0,
        val error: String? = null,
    )

    @Volatile var state = State()
        private set

    /** Called on the worker thread whenever [state] changes; post to the UI thread yourself. */
    @Volatile var listener: ((State) -> Unit)? = null

    private fun set(s: State) { state = s; listener?.invoke(s) }
    private fun fail(message: String, e: Throwable? = null): State {
        Log.w(TAG, message, e)
        set(state.copy(phase = Phase.ERROR, error = message))
        return state
    }

    // ------------------------------------------------------------------ pure helpers (tested)

    /** [1,0,14] from "1.0.14" or "v1.0.14"; null when not a version. */
    fun parseVersion(v: String?): List<Int>? =
        Regex("""^v?(\d+)\.(\d+)\.(\d+)$""").matchEntire(v?.trim() ?: "")?.groupValues?.drop(1)?.map { it.toInt() }

    /** >0 when a is newer than b, <0 when older, 0 when the same. */
    fun compareVersions(a: String?, b: String?): Int {
        val x = parseVersion(a) ?: listOf(0, 0, 0)
        val y = parseVersion(b) ?: listOf(0, 0, 0)
        for (i in 0..2) if (x[i] != y[i]) return x[i] - y[i]
        return 0
    }

    /** The newest Android release with an .apk; skips Windows (desktop-v…), drafts and pre-releases. */
    fun pickLatest(releases: List<Release>): Latest? {
        var best: Latest? = null
        for (r in releases) {
            if (r.draft || r.prerelease || !r.tag.startsWith("v")) continue
            val version = r.tag.removePrefix("v")
            if (parseVersion(version) == null) continue
            val asset = r.assets.firstOrNull { it.name.endsWith(".apk", ignoreCase = true) } ?: continue
            if (best != null && compareVersions(version, best.version) <= 0) continue
            val sha = Regex("^sha256:([0-9a-fA-F]{64})$").matchEntire(asset.digest ?: "")?.groupValues?.get(1)?.lowercase()
            best = Latest(version, asset.url, asset.name, asset.size, sha)
        }
        return best
    }

    // ------------------------------------------------------------------ network and install (worker thread)

    private fun parseReleases(json: String): List<Release> {
        val arr = JSONArray(json)
        return (0 until arr.length()).map { i ->
            val r = arr.getJSONObject(i)
            val assets = r.optJSONArray("assets") ?: JSONArray()
            Release(
                tag = r.optString("tag_name"),
                draft = r.optBoolean("draft"),
                prerelease = r.optBoolean("prerelease"),
                assets = (0 until assets.length()).map { j ->
                    val a = assets.getJSONObject(j)
                    Asset(a.optString("name"), a.optString("browser_download_url"), a.optLong("size"), a.optString("digest").ifBlank { null })
                },
            )
        }
    }

    fun check(currentVersion: String): State {
        if (state.phase == Phase.DOWNLOADING || state.phase == Phase.INSTALLING) return state
        set(state.copy(phase = Phase.CHECKING, error = null))
        val releases = try {
            val conn = (URL("https://api.github.com/repos/$REPO/releases?per_page=50").openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000; readTimeout = 15_000
                setRequestProperty("Accept", "application/vnd.github+json")
                setRequestProperty("User-Agent", "UltraPOS-Android")
            }
            try {
                if (conn.responseCode != 200) return fail("Could not check for updates (GitHub answered ${conn.responseCode}). Try again in a few minutes.")
                parseReleases(conn.inputStream.bufferedReader().use { it.readText() })
            } finally { conn.disconnect() }
        } catch (e: Exception) {
            return fail("Could not reach the update server. Check the internet connection and try again.", e)
        }
        val latest = pickLatest(releases) ?: return fail("No Android version was found on the update server.")
        val phase = if (compareVersions(latest.version, currentVersion) > 0) Phase.AVAILABLE else Phase.CURRENT
        Log.i(TAG, "this is $currentVersion, newest is ${latest.version}")
        set(State(phase = phase, latest = latest))
        return state
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) { val n = input.read(buf); if (n < 0) break; md.update(buf, 0, n) }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun verified(file: File, latest: Latest): Boolean {
        if (!file.isFile || (latest.size > 0 && file.length() != latest.size)) return false
        return latest.sha256?.let { runCatching { sha256(file) == it }.getOrDefault(false) } ?: (latest.size > 0)
    }

    fun download(context: Context): State {
        val latest = state.latest
        if (state.phase != Phase.AVAILABLE || latest == null) return state
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val file = File(dir, latest.name)
        if (verified(file, latest)) {
            Log.i(TAG, "reusing ${latest.name} downloaded earlier")
            set(state.copy(phase = Phase.READY, received = latest.size, total = latest.size))
            return state
        }
        dir.listFiles()?.filter { it.name != latest.name }?.forEach { it.delete() } // older APKs
        set(state.copy(phase = Phase.DOWNLOADING, received = 0, total = latest.size, error = null))
        val part = File(dir, "${latest.name}.part")
        try {
            val conn = (URL(latest.url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000; readTimeout = 30_000
                setRequestProperty("User-Agent", "UltraPOS-Android")
            }
            try {
                if (conn.responseCode != 200) return fail("The download failed (${conn.responseCode}). Try again.")
                val total = conn.contentLengthLong.takeIf { it > 0 } ?: latest.size
                var received = 0L
                var lastShown = 0L
                conn.inputStream.use { input ->
                    part.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf); if (n < 0) break
                            out.write(buf, 0, n)
                            received += n
                            if (received - lastShown > 256 * 1024) { lastShown = received; set(state.copy(received = received, total = total)) }
                        }
                    }
                }
                set(state.copy(received = received, total = total))
            } finally { conn.disconnect() }
        } catch (e: Exception) {
            part.delete()
            return fail("The download stopped before it finished. Check the internet connection and try again.", e)
        }
        if (!verified(part, latest)) {
            part.delete()
            return fail("The downloaded update was damaged, so it was not installed. Try again.")
        }
        file.delete()
        part.renameTo(file)
        Log.i(TAG, "downloaded ${latest.name}, ${file.length()} bytes")
        set(state.copy(phase = Phase.READY))
        return state
    }

    /** Android asks once per app to allow "Install unknown apps"; false means that screen was opened. */
    fun ensureInstallAllowed(context: Context): Boolean {
        if (context.packageManager.canRequestPackageInstalls()) return true
        context.startActivity(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        return false
    }

    /** Hands the downloaded APK to PackageInstaller. Android then shows its own confirm. */
    fun install(context: Context): State {
        val latest = state.latest
        if (state.phase != Phase.READY || latest == null) return state
        val file = File(File(context.cacheDir, "updates"), latest.name)
        if (!file.isFile) return fail("The downloaded update is gone. Tap Try again.")
        set(state.copy(phase = Phase.INSTALLING))
        try {
            val installer = context.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(context.packageName)
                setSize(file.length())
                if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
            val id = installer.createSession(params)
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, file.length()).use { out ->
                    file.inputStream().use { it.copyTo(out, 64 * 1024) }
                    session.fsync(out)
                }
                val status = Intent(context, UpdateReceiver::class.java).setAction(ACTION_INSTALL_STATUS)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                session.commit(PendingIntent.getBroadcast(context, id, status, flags).intentSender)
            }
            Log.i(TAG, "install session $id committed for ${latest.version}")
        } catch (e: Exception) {
            return fail("Android would not start the update: ${e.message ?: e.javaClass.simpleName}", e)
        }
        return state
    }

    /** From [UpdateReceiver]: the install failed or was cancelled. */
    fun installFailed(message: String) { fail(message) }
}

/**
 * Install progress from PackageInstaller (shows Android's confirm when it asks for one), and
 * MY_PACKAGE_REPLACED: the update is in, so open the cashier screen again. The app holds the
 * "display over other apps" permission, which lets it start from the background.
 */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            AppUpdater.ACTION_INSTALL_STATUS -> {
                when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                    PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                        @Suppress("DEPRECATION")
                        val confirm = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                        else intent.getParcelableExtra(Intent.EXTRA_INTENT)
                        confirm?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)?.let { context.startActivity(it) }
                    }
                    PackageInstaller.STATUS_SUCCESS -> Log.i("AppUpdater", "update installed")
                    else -> {
                        val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
                        AppUpdater.installFailed(
                            if (status == PackageInstaller.STATUS_FAILURE_ABORTED) "The update was cancelled. Tap Try again to install it."
                            else "The update did not install${msg?.let { ": $it" } ?: "."}"
                        )
                    }
                }
            }
            Intent.ACTION_MY_PACKAGE_REPLACED -> {
                context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }
}
