package com.pos.dualscreen

import android.Manifest
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.print.PrintAttributes
import android.print.PrintManager
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException

/**
 * Everything a plain Android WebView can't do for the POS, so every page works the way it
 * does in Chrome:
 *
 * - **window.UltraPosAndroid**, the channel the POS already speaks to its own Android app
 *   (myenterprisex src/lib/androidBridge.ts and android/…/MainActivity.java). With it the POS:
 *   - prints every page through Android's print screen: window.print(), the window.open('')
 *     print popups (payslips, hotel folios, delivery slips, tables, contracts…) and the hidden
 *     iframe prints. Without it those popups replaced the cashier screen with a black page.
 *   - saves exports (PDF, CSV, Excel, pictures) to Downloads and opens them;
 *   - opens other sites in the browser; a new-tab page of the POS's own site (the kitchen display,
 *     a storefront) opens in the cashier screen, signed in, and Back returns to the POS;
 *   - reads and writes NFC cards (NfcBridge) on terminals that have NFC.
 * - **navigator.share**, missing in a WebView: Android's share sheet (links, text, pictures).
 * - **File uploads** (`<input type=file>`), including "take a photo" inputs, which open the camera.
 * - **Camera** (barcode scanner, attendance photo) and **location** (check-in) for the POS only.
 * - **Popups** a page opens without going through the channel: a POS page opens in the cashier
 *   screen, another site's page goes to the browser, a written print popup is printed.
 * - **Downloads** of ordinary file links, to Downloads.
 *
 * Only the cashier screen gets this, and only pages on the cashier URL's own origin may use the
 * channel, the camera or location (never a frame from another site embedded in the page).
 */
class PosWebBridge(
    private val activity: ComponentActivity,
    private val cashierUrl: () -> String,
    /** Loads a page of the POS's own site in the cashier screen. */
    private val openInApp: (String) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    val nfc = NfcBridge(activity, ::emit, ::sendInfo)

    private var view: WebView? = null
    private var listenOrigin: String? = null
    private var scriptHandler: androidx.webkit.ScriptHandler? = null
    /** The POS page's end of the channel; events for the page go here. */
    private var page: JavaScriptReplyProxy? = null

    /** Kept alive while Android's print screen is open (it reads from this view). */
    private var printView: WebView? = null
    private var popup: WebView? = null

    // Uploads and permission prompts in flight.
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var afterPermissions: ((Map<String, Boolean>) -> Unit)? = null

    private val pickLauncher =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = fileCallback ?: return@registerForActivityResult
            fileCallback = null
            val photo = cameraOutput
            cameraOutput = null
            cb.onReceiveValue(pickedUris(result.resultCode, result.data, photo))
        }

    private val permissionLauncher =
        activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
            val next = afterPermissions
            afterPermissions = null
            next?.invoke(granted)
        }

    // ---------------------------------------------------------------- setup

    /** Call for the cashier WebView, again after it is rebuilt, and when the cashier URL changes. */
    fun attach(webView: WebView) {
        val origin = originOf(cashierUrl())
        if (view === webView && listenOrigin == origin) return
        detach()
        view = webView
        listenOrigin = origin
        webView.settings.setGeolocationEnabled(true)
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            download(url, userAgent, contentDisposition, mimeType)
        }
        if (origin == null || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Log.w(TAG, "Page channel off (origin=$origin): printing popups and exports use the fallbacks")
            return
        }
        try {
            WebViewCompat.addWebMessageListener(webView, CHANNEL, setOf(origin), ::onPageMessage)
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                scriptHandler = WebViewCompat.addDocumentStartJavaScript(webView, SHARE_SHIM, setOf(origin))
            }
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "Page channel not available for $origin", e)
            listenOrigin = null
        }
    }

    private fun detach() {
        val v = view ?: return
        if (listenOrigin != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try { WebViewCompat.removeWebMessageListener(v, CHANNEL) } catch (_: Exception) {}
        }
        scriptHandler?.remove()
        scriptHandler = null
        page = null
        view = null
        listenOrigin = null
    }

    /** A new page in the cashier view: it says hello again, and its card reader starts off. */
    fun onPageStarted() {
        page = null
        nfc.setScanning(false)
    }

    fun onResume() = nfc.onResume()
    fun onPause() = nfc.onPause()

    fun destroy() {
        nfc.onPause()
        nfc.destroy()
        detach()
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        popup?.destroy()
        popup = null
        printView?.destroy()
        printView = null
    }

    // ---------------------------------------------------------------- page → app

    private fun onPageMessage(
        webView: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, reply: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame || originOf(sourceOrigin.toString()) != listenOrigin) return
        val m = try { JSONObject(message.data ?: return) } catch (e: JSONException) { return }
        page = reply
        when (m.optString("cmd")) {
            "hello" -> sendInfo()
            "scan" -> nfc.setScanning(m.optBoolean("on"))
            "write" -> nfc.requestWrite(m.optString("id"), m.optString("records"), m.optString("serial"))
            "print" -> print(m.optString("html"), m.optString("title"))
            "save" -> saveFile(m.optString("name"), m.optString("mime"), m.optString("data"))
            "open" -> openLink(m.optString("url"))
            "share" -> share(m)
            "nfcSettings" -> startFirst(Intent(Settings.ACTION_NFC_SETTINGS), Intent(Settings.ACTION_WIRELESS_SETTINGS))
        }
    }

    /** Tells the page what the app can do and whether NFC is on (again whenever NFC is switched). */
    private fun sendInfo(): Unit = emit(
        JSONObject()
            .put("type", "info")
            .put("app", "ultrapos-dualscreen")
            .put("version", BuildConfig.VERSION_NAME)
            .put("nfc", nfc.state()),
    )

    private fun emit(event: JSONObject) {
        val json = event.toString()
        main.post { page?.postMessage(json) }
    }

    // ---------------------------------------------------------------- printing

    /**
     * Prints a finished page through Android's print screen (pick a printer, or Save as PDF).
     * The page sends its document with scripts taken out, so the print view runs none.
     */
    fun print(html: String, rawTitle: String) {
        val title = jobName(rawTitle)
        val base = listenOrigin?.let { "$it/" }
        val pv = WebView(activity)
        pv.settings.javaScriptEnabled = false
        pv.webViewClient = object : WebViewClient() {
            private var started = false
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) = true // never navigates
            override fun onPageFinished(v: WebView, url: String?) {
                if (started) return
                started = true
                // Give pictures and fonts a moment, then hand the page to Android.
                v.postDelayed({ printWebView(v, title) }, 400)
            }
        }
        printView?.destroy()
        printView = pv
        pv.loadDataWithBaseURL(base, html, "text/html", "utf-8", null)
    }

    private fun printWebView(v: WebView, title: String) {
        if (activity.isFinishing || activity.isDestroyed) return
        val pm = activity.getSystemService(Context.PRINT_SERVICE) as? PrintManager
        if (pm == null) {
            toast("Printing isn't available on this device")
            return
        }
        try {
            pm.print(title, v.createPrintDocumentAdapter(title), PrintAttributes.Builder().build())
        } catch (e: Exception) {
            Log.w(TAG, "Print failed", e)
            toast("Couldn't open printing")
        }
    }

    // ---------------------------------------------------------------- files and links

    /** A file the page made (PDF, CSV, Excel export, picture): saved to Downloads, then opened. */
    private fun saveFile(rawName: String, rawMime: String, base64: String) {
        val bytes = try { Base64.decode(base64, Base64.DEFAULT) } catch (e: IllegalArgumentException) {
            toast("Couldn't save the file")
            return
        }
        val name = safeFileName(rawName)
        val mime = rawMime.ifBlank { "application/octet-stream" }
        try {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
            }
            val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("no Downloads folder")
            activity.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("can't write")
            toast("Saved to Downloads: $name")
            try {
                activity.startActivity(
                    Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                )
            } catch (_: ActivityNotFoundException) {
                // saved; nothing on the terminal opens this kind of file
            }
        } catch (e: Exception) {
            Log.w(TAG, "Save failed", e)
            toast("Couldn't save the file")
        }
    }

    /** An ordinary file link (not made by the page): Android's downloader, with the POS's sign-in cookies. */
    private fun download(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        if (!url.startsWith("http://") && !url.startsWith("https://")) return // blob:/data: go through the channel
        try {
            val name = safeFileName(URLUtil.guessFileName(url, contentDisposition, mimeType))
            val req = DownloadManager.Request(Uri.parse(url))
                .setMimeType(mimeType)
                .addRequestHeader("User-Agent", userAgent ?: "")
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
            (activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
            toast("Downloading $name")
        } catch (e: Exception) {
            Log.w(TAG, "Download failed: $url", e)
            openOutside(url)
        }
    }

    /**
     * A page the POS opens in a new tab. Its own site (the kitchen display, a storefront) opens in
     * the cashier screen: the browser has no POS sign-in and only showed the login page or a bare
     * link. Back returns to the POS. Any other site goes to the browser.
     */
    private fun openLink(url: String) {
        if (opensInApp(url, cashierUrl())) main.post { openInApp(url) } else openOutside(url)
    }

    /** Another site's page: the browser, so the POS page (and its cart) stays put. */
    fun openOutside(url: String) {
        val uri = Uri.parse(url)
        val scheme = uri.scheme?.lowercase() ?: return
        if (scheme in BLOCKED_SCHEMES) return
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            toast("No app on this terminal can open this link")
        }
    }

    /** navigator.share(): Android's share sheet, with any files as attachments. */
    private fun share(m: JSONObject) {
        val text = listOf(m.optString("text"), m.optString("url")).filter { it.isNotBlank() }.joinToString("\n")
        val files = m.optJSONArray("files") ?: JSONArray()
        val uris = ArrayList<Uri>()
        var mime = "text/plain"
        for (i in 0 until files.length()) {
            val f = files.optJSONObject(i) ?: continue
            val bytes = try { Base64.decode(f.optString("data"), Base64.DEFAULT) } catch (e: IllegalArgumentException) { continue }
            val out = sharedFile(safeFileName(f.optString("name")))
            try { out.writeBytes(bytes) } catch (e: IOException) { continue }
            uris += FileProvider.getUriForFile(activity, authority(), out)
            mime = if (uris.size == 1) f.optString("mime").ifBlank { "*/*" } else "*/*"
        }
        if (text.isBlank() && uris.isEmpty()) return
        val send = if (uris.size > 1) {
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
        } else {
            Intent(Intent.ACTION_SEND).apply { uris.firstOrNull()?.let { putExtra(Intent.EXTRA_STREAM, it) } }
        }
        send.type = mime
        if (text.isNotBlank()) send.putExtra(Intent.EXTRA_TEXT, text)
        m.optString("title").takeIf { it.isNotBlank() }?.let { send.putExtra(Intent.EXTRA_SUBJECT, it) }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            activity.startActivity(Intent.createChooser(send, m.optString("title").ifBlank { "Share" }))
        } catch (_: ActivityNotFoundException) {
            toast("No app on this terminal can share this")
        }
    }

    // ---------------------------------------------------------------- browser features

    /** The cashier screen's WebChromeClient: uploads, camera, location and popups. */
    fun chromeClient(): WebChromeClient = object : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            chooseFiles(params)
            return true
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            main.post {
                if (originOf(request.origin.toString()) != listenOrigin ||
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE !in request.resources
                ) {
                    request.deny()
                    return@post
                }
                // Camera only (barcode scanner, attendance photo); the POS never records sound.
                withPermissions(arrayOf(Manifest.permission.CAMERA)) { ok ->
                    if (ok) request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) else request.deny()
                }
            }
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            if (originOf(origin) != listenOrigin) {
                callback.invoke(origin, false, false)
                return
            }
            withPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)) {
                callback.invoke(origin, hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
                    hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION), false)
            }
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean =
            openPopup(resultMsg)
    }

    private fun chooseFiles(params: WebChromeClient.FileChooserParams) {
        val accept = params.acceptTypes.joinToString(",").lowercase()
        val images = accept.isBlank() || "image" in accept || "*/*" in accept
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val pick = params.createIntent().apply {
            if (multiple) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        if (!images) return launchPicker(pick, null)
        // A photo input: offer the camera (straight to it for "take a photo" inputs).
        withPermissions(arrayOf(Manifest.permission.CAMERA)) { ok ->
            val camera = if (ok) cameraIntent() else null
            when {
                camera == null -> launchPicker(pick, null)
                params.isCaptureEnabled -> launchPicker(camera.first, camera.second)
                else -> launchPicker(
                    Intent.createChooser(pick, params.title ?: "Choose a file")
                        .putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera.first)),
                    camera.second,
                )
            }
        }
    }

    private fun launchPicker(intent: Intent, photo: Uri?) {
        cameraOutput = photo
        try {
            pickLauncher.launch(intent)
        } catch (_: ActivityNotFoundException) {
            cameraOutput = null
            fileCallback?.onReceiveValue(null)
            fileCallback = null
            toast("No app on this terminal can pick files")
        }
    }

    private fun cameraIntent(): Pair<Intent, Uri>? {
        val out = sharedFile("photo-${System.currentTimeMillis()}.jpg")
        val uri = FileProvider.getUriForFile(activity, authority(), out)
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return if (intent.resolveActivity(activity.packageManager) != null) intent to uri else null
    }

    private fun pickedUris(resultCode: Int, data: Intent?, photo: Uri?): Array<Uri>? {
        if (resultCode != android.app.Activity.RESULT_OK) return null
        val picked = buildList {
            data?.clipData?.let { clip -> for (i in 0 until clip.itemCount) add(clip.getItemAt(i).uri) }
            if (isEmpty()) data?.data?.let { add(it) }
        }
        if (picked.isNotEmpty()) return picked.toTypedArray()
        // The camera answered: the photo is in the file we gave it.
        return photo?.let { arrayOf(it) }
    }

    /**
     * A popup the page opened without the channel (a link with target=_blank, or a page that loaded
     * before the channel). A web page goes to the browser; a print document written into a blank
     * popup is printed. Either way the cashier screen stays where it was.
     */
    private fun openPopup(resultMsg: Message): Boolean {
        val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
        popup?.destroy()
        val pop = WebView(activity)
        popup = pop
        var finished = false
        fun finish(printIt: Boolean) {
            if (finished) return
            finished = true
            if (!printIt) {
                main.post { if (popup === pop) { popup = null; pop.destroy() } }
                return
            }
            pop.evaluateJavascript("(document.body ? document.body.innerText.trim().length + document.images.length : 0)") { n ->
                if ((n?.toIntOrNull() ?: 0) > 0) printWebView(pop, jobName("Ultra POS")) else finish(false)
            }
        }
        pop.settings.javaScriptEnabled = true
        pop.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                if (r.url.scheme?.lowercase() in setOf("about", "javascript")) return false
                openLink(r.url.toString())
                finish(false)
                return true
            }

            override fun onPageStarted(v: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (url != null && !url.startsWith("about:") && !url.startsWith("javascript:")) {
                    v.stopLoading()
                    openLink(url)
                    finish(false)
                }
            }
        }
        pop.webChromeClient = object : WebChromeClient() {
            override fun onCloseWindow(window: WebView) = finish(true)
        }
        transport.webView = pop
        resultMsg.sendToTarget()
        main.postDelayed({ finish(true) }, POPUP_PRINT_DELAY_MS)
        return true
    }

    // ---------------------------------------------------------------- helpers

    private fun withPermissions(perms: Array<String>, then: (Boolean) -> Unit) {
        val missing = perms.filterNot(::hasPermission)
        if (missing.isEmpty()) return then(true)
        afterPermissions?.invoke(emptyMap()) // an older prompt never answered
        afterPermissions = { _ -> then(perms.any(::hasPermission)) }
        try {
            permissionLauncher.launch(missing.toTypedArray())
        } catch (e: IllegalStateException) {
            afterPermissions = null
            then(false)
        }
    }

    private fun hasPermission(p: String) =
        ContextCompat.checkSelfPermission(activity, p) == PackageManager.PERMISSION_GRANTED

    private fun startFirst(vararg intents: Intent) {
        for (i in intents) {
            try { activity.startActivity(i); return } catch (_: ActivityNotFoundException) {}
        }
    }

    private fun authority() = "${activity.packageName}.files"

    private fun sharedFile(name: String): File =
        File(activity.cacheDir, "shared").apply { mkdirs() }.resolve(name)

    private fun toast(text: String) = main.post { Toast.makeText(activity, text, Toast.LENGTH_LONG).show() }

    companion object {
        private const val TAG = "PosWebBridge"
        const val CHANNEL = "UltraPosAndroid"
        private const val POPUP_PRINT_DELAY_MS = 1_500L
        private val BLOCKED_SCHEMES = setOf("javascript", "file", "content", "about", "data", "blob")

        /** "https://host[:port]" of a URL, or null when it isn't http(s). */
        fun originOf(url: String): String? {
            val u = try { java.net.URI(url.trim()) } catch (e: Exception) { return null }
            val scheme = u.scheme?.lowercase() ?: return null
            val host = u.host?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            val port = if (u.port > 0 && u.port != defaultPort(scheme)) ":${u.port}" else ""
            return "$scheme://$host$port"
        }

        private fun defaultPort(scheme: String) = if (scheme == "https") 443 else 80

        /** True for an http(s) page on the cashier URL's own site: it opens inside the app. */
        fun opensInApp(url: String, cashierUrl: String): Boolean {
            val origin = originOf(url) ?: return false
            return origin == originOf(cashierUrl)
        }

        /** A file name Android accepts: no path parts or reserved characters, never blank. */
        fun safeFileName(raw: String): String =
            raw.substringAfterLast('/').substringAfterLast('\\')
                .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().trim('.')
                .ifBlank { "download" }.take(120)

        fun jobName(raw: String): String =
            raw.replace(Regex("[^A-Za-z0-9 _.-]"), " ").replace(Regex("\\s+"), " ").trim().ifBlank { "Ultra POS" }

        /**
         * navigator.share for the POS (a WebView has none). Runs before the page's own scripts, on
         * the cashier origin's top frame only; sends text, the link and files (as base64) to the app.
         */
        val SHARE_SHIM = """
            (function () {
              if (window.top !== window || navigator.share) return;
              function b64(f) {
                return new Promise(function (ok, no) {
                  var r = new FileReader();
                  r.onload = function () { ok(String(r.result).replace(/^data:[^,]*,/, '')); };
                  r.onerror = function () { no(r.error); };
                  r.readAsDataURL(f);
                });
              }
              navigator.share = function (d) {
                d = d || {};
                var ch = window.$CHANNEL;
                if (!ch) return Promise.reject(new DOMException('Sharing is not available', 'NotAllowedError'));
                var files = Array.prototype.slice.call(d.files || []);
                return Promise.all(files.map(function (f) {
                  return b64(f).then(function (data) {
                    return { name: f.name || 'file', mime: f.type || 'application/octet-stream', data: data };
                  });
                })).then(function (fs) {
                  ch.postMessage(JSON.stringify({ cmd: 'share', title: String(d.title || ''), text: String(d.text || ''),
                    url: d.url ? String(d.url) : '', files: fs }));
                });
              };
              navigator.canShare = function (d) { return !!d && !!(d.url || d.text || d.title || (d.files && d.files.length)); };
            })();
        """.trimIndent()
    }
}
