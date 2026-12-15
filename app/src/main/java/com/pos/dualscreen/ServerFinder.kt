package com.pos.dualscreen

import android.content.Context
import android.net.ConnectivityManager
import android.util.Log
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.URI
import java.net.URL
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Finds the store's own PC server (the offline store server, port 4173) on the terminal's
 * network when the saved address stops answering: first the saved address, then every
 * address of the Wi-Fi network the terminal is on. A store server answers
 * /__store/status on http and https alike (store-server/src/serve.ts), so http is used:
 * the terminal doesn't trust the server's own certificate.
 */
object ServerFinder {
    private const val TAG = "ServerFinder"
    const val DEFAULT_PORT = 4173
    private const val STATUS_PATH = "/__store/status"
    private const val SCAN_THREADS = 48

    /** What [find] saw: the origin that answered, and whether it differs from the saved one. */
    data class Found(val origin: String, val moved: Boolean)

    // ------------------------------------------------------------ pure helpers (unit tested)

    /** True for a store PC on this network (a private IP, *.local, localhost); false for the cloud. */
    fun isLocalServerUrl(url: String?): Boolean {
        val u = parse(url) ?: return false
        val host = u.host?.lowercase() ?: return false
        return isPrivateIpv4(host) || host.endsWith(".local") || host == "localhost"
    }

    fun isPrivateIpv4(host: String): Boolean {
        val p = ipv4Parts(host) ?: return false
        return p[0] == 10 || (p[0] == 172 && p[1] in 16..31) || (p[0] == 192 && p[1] == 168)
    }

    /** The port the saved address uses; a store server address without one means 4173 was left off. */
    fun portOf(url: String?): Int {
        val u = parse(url) ?: return DEFAULT_PORT
        return if (u.port > 0) u.port else DEFAULT_PORT
    }

    /** "https://192.168.1.5:4173/store/x" → "http://192.168.1.5:4173". */
    fun httpOrigin(url: String?): String? {
        val u = parse(url) ?: return null
        val host = u.host ?: return null
        return "http://$host:${portOf(url)}"
    }

    /** The same page (path, query, fragment) on another server: "http://10.0.0.9:4173". */
    fun withOrigin(url: String, origin: String): String {
        val u = parse(url) ?: return origin
        val rest = url.trim().substringAfter("://").let { r ->
            val slash = r.indexOfAny(charArrayOf('/', '?', '#'))
            if (slash < 0) "" else r.substring(slash)
        }
        return if (u.host == null) origin else origin.trimEnd('/') + rest
    }

    /** The reply of a store server's /__store/status, and not some other web server's page. */
    fun looksLikeStoreServer(body: String): Boolean {
        val b = body.trim()
        return b.startsWith("{") && b.contains("\"closed\"") && b.contains("\"license\"")
    }

    /**
     * Every other address of the /24 network the terminal is on (a bigger network is
     * narrowed to the terminal's own /24), the ones nearest [near] first: a PC that got a
     * new address from the router usually lands close to its old one.
     */
    fun subnetHosts(deviceIp: String, near: String? = null): List<String> {
        val d = ipv4Parts(deviceIp) ?: return emptyList()
        val base = "${d[0]}.${d[1]}.${d[2]}"
        val n = ipv4Parts(near ?: "")?.takeIf { it[0] == d[0] && it[1] == d[1] && it[2] == d[2] }?.get(3)
        val order = (1..254).filter { it != d[3] }
            .sortedWith(compareBy({ if (n == null) 0 else Math.abs(it - n) }, { it }))
        return order.map { "$base.$it" }
    }

    private fun ipv4Parts(host: String): List<Int>? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val nums = parts.map { it.toIntOrNull() ?: return null }
        return nums.takeIf { it.all { n -> n in 0..255 } }
    }

    private fun parse(url: String?): URI? {
        val u = try { URI(url?.trim() ?: return null) } catch (e: Exception) { return null }
        val scheme = u.scheme?.lowercase() ?: return null
        return u.takeIf { scheme == "http" || scheme == "https" }
    }

    // ------------------------------------------------------------ network (background thread only)

    /** True when [origin] is a store server that answers now. */
    fun answers(origin: String, timeoutMs: Int = 1500): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(origin.trimEnd('/') + STATUS_PATH).openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs * 2
                useCaches = false
                instanceFollowRedirects = false
            }
            if (conn.responseCode != 200) return false
            val body = conn.inputStream.use { s ->
                val buf = ByteArray(4096)
                var n = 0
                while (n < buf.size) { val r = s.read(buf, n, buf.size - n); if (r < 0) break; n += r }
                String(buf, 0, n)
            }
            looksLikeStoreServer(body)
        } catch (e: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    /** The terminal's own IPv4 address on its current network, or null when it has none. */
    fun deviceIpv4(context: Context): String? {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
        val props = cm.getLinkProperties(cm.activeNetwork) ?: return null
        return props.linkAddresses.map { it.address }
            .firstOrNull { it is Inet4Address && !it.isLoopbackAddress }?.hostAddress
    }

    /**
     * The saved server if it still answers; otherwise the first store server found on this
     * network (saved port first, then 4173). Null when none answers. Takes a few seconds.
     */
    fun find(context: Context, savedUrl: String): Found? {
        val saved = httpOrigin(savedUrl)
        if (saved != null && answers(saved)) return Found(saved, moved = !savedUrl.trim().startsWith(saved))
        val ip = deviceIpv4(context) ?: return null
        val savedHost = parse(savedUrl)?.host
        val hosts = subnetHosts(ip, savedHost)
        for (port in listOf(portOf(savedUrl), DEFAULT_PORT).distinct()) {
            val origin = scan(hosts, port) ?: continue
            Log.i(TAG, "Store server found at $origin (saved: $savedUrl)")
            return Found(origin, moved = origin != saved)
        }
        return null
    }

    private fun scan(hosts: List<String>, port: Int): String? {
        val pool = Executors.newFixedThreadPool(SCAN_THREADS)
        try {
            val done = ExecutorCompletionService<String?>(pool)
            hosts.forEach { h -> done.submit { "http://$h:$port".takeIf { answers(it, timeoutMs = 600) } } }
            repeat(hosts.size) {
                val f = done.poll(10, TimeUnit.SECONDS) ?: return null
                val hit = try { f.get() } catch (e: Exception) { null }
                if (hit != null) return hit
            }
            return null
        } finally {
            pool.shutdownNow()
        }
    }
}
