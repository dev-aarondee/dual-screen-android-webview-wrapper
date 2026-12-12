package com.pos.dualscreen

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.Presentation
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.provider.Settings
import android.text.InputType
import android.util.Log
import android.view.Display
import android.view.MotionEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.util.concurrent.Executors

/**
 * Thin dual-screen shell for the Ultra POS web app.
 *
 * Display 0 (10.1" cashier touchscreen) shows [PREF_MAIN_URL] in a full-screen WebView.
 * The first presentation display (4.5" customer screen) shows [PREF_CUSTOMER_URL] in a
 * WebView inside an [android.app.Presentation]. Both WebViews live in the same process, so
 * same-origin localStorage / IndexedDB / BroadcastChannel are shared between the screens.
 *
 * Tap the top-left corner 5 times quickly to change the URLs and the cashier screen's zoom.
 */
class MainActivity : ComponentActivity() {

    private lateinit var mainWebView: WebView
    /** Holds [mainWebView] and zooms it (Settings → Screen size). */
    private lateinit var zoomFrame: ZoomFrame
    private var printerBridge: NativePrinterBridge? = null
    /** Printing, exports, links, NFC, uploads, camera, location and share for the POS page. */
    private var webBridge: PosWebBridge? = null
    private lateinit var displayManager: DisplayManager
    private var customerPresentation: CustomerPresentation? = null
    private var overlayPromptShown = false
    private var urlDialog: AlertDialog? = null
    private var autoCustomerUrl: String? = null
    private var lastCashierUrl: String? = null
    /** True while the cashier screen is visible; the customer screen only shows then. */
    private var inForeground = false

    private val prefs by lazy { getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) }
    private val mainHandler = Handler(Looper.getMainLooper())

    // Black-screen watchdog and store-server finder (see [checkCashierShowing]).
    private val finderThread = Executors.newSingleThreadExecutor()
    /** Settings → Update to latest version: check and download off the UI thread. */
    private val updateThread = Executors.newSingleThreadExecutor()
    private var finding = false
    private var lastRecoverAt = 0L
    private val blankCheck = Runnable { checkCashierShowing() }

    // 5-tap hotspot state
    private var hotspotTapCount = 0
    private var hotspotFirstTapAt = 0L

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = refreshPresentation()
        override fun onDisplayRemoved(displayId: Int) = refreshPresentation()
        override fun onDisplayChanged(displayId: Int) {
            // Only rebuild if the display we're on went away or a better one appeared.
            val current = customerPresentation
            if (current == null || current.display.displayId == displayId) refreshPresentation()
        }
    }

    // ---------------------------------------------------------------- lifecycle

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        webBridge = PosWebBridge(this, { mainUrl() }) { url -> mainWebView.loadUrl(url) }
        mainWebView = createCashierWebView()
        webBridge?.attach(mainWebView)
        // Bluetooth/USB receipt printing (WebView has no Web Bluetooth or WebUSB).
        printerBridge = NativePrinterBridge(this) { mainUrl() }.also { it.attach(mainWebView) }
        zoomFrame = ZoomFrame(this).apply {
            zoom = zoomPercent() / 100f
            addView(mainWebView)
        }
        setContentView(zoomFrame)
        enterImmersive()

        // After Android recreates the app, load the page the cashier was on. (WebView.restoreState
        // can leave a blank white page, since it no longer restores what was on screen.)
        val savedUrl = savedInstanceState?.getString(STATE_CASHIER_URL)?.takeIf { it.startsWith("http") }
        mainWebView.loadUrl(savedUrl ?: mainUrl())

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Never let a stray back gesture close the POS.
                if (mainWebView.canGoBack()) mainWebView.goBack()
            }
        })

        displayManager = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        displayManager.registerDisplayListener(displayListener, mainHandler)
    }

    override fun onStart() {
        super.onStart()
        inForeground = true
        refreshPresentation()
    }

    override fun onStop() {
        // The cashier left the app (Home, recents, another app, screen off): close the customer
        // screen too, so it never shows a stale cart. It comes back in onStart.
        inForeground = false
        dismissPresentation()
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        enterImmersive()
        mainWebView.onResume()
        webBridge?.onResume()
        maybePromptOverlayPermission()
        refreshPresentation()
        armBlankCheck(BLANK_AFTER_FINISH_MS)
    }

    override fun onPause() {
        webBridge?.onPause()
        mainWebView.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enterImmersive()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        (mainWebView.url ?: lastCashierUrl)?.takeIf { it.startsWith("http") }
            ?.let { outState.putString(STATE_CASHIER_URL, it) }
    }

    override fun onDestroy() {
        displayManager.unregisterDisplayListener(displayListener)
        mainHandler.removeCallbacksAndMessages(null)
        finderThread.shutdownNow()
        urlDialog?.dismiss()
        urlDialog = null
        dismissPresentation()
        printerBridge?.destroy()
        printerBridge = null
        webBridge?.destroy()
        webBridge = null
        destroyWebView(mainWebView)
        super.onDestroy()
    }

    // ---------------------------------------------------------------- hotspot

    /** Counts taps in the top-left corner without consuming them, so the web UI still works. */
    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (ev.actionMasked == MotionEvent.ACTION_DOWN) {
            val size = HOTSPOT_DP * resources.displayMetrics.density
            if (ev.x <= size && ev.y <= size) {
                val now = SystemClock.uptimeMillis()
                if (now - hotspotFirstTapAt > HOTSPOT_WINDOW_MS) {
                    hotspotFirstTapAt = now
                    hotspotTapCount = 0
                }
                hotspotTapCount++
                if (hotspotTapCount >= HOTSPOT_TAPS) {
                    hotspotTapCount = 0
                    hotspotFirstTapAt = 0
                    showUrlDialog()
                }
            } else {
                hotspotTapCount = 0
            }
        }
        return super.dispatchTouchEvent(ev)
    }

    private fun showUrlDialog() {
        if (urlDialog?.isShowing == true) return
        val pad = (20 * resources.displayMetrics.density).toInt()

        fun label(text: String) = TextView(this).apply { this.text = text }
        fun field(value: String) = EditText(this).apply {
            setText(value)
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSelectAllOnFocus(true)
        }

        val mainField = field(mainUrl())
        val customerField = field(customerUrl()).apply {
            hint = "Blank = the cashier's store second screen"
        }
        // Screen size: changes at once and is saved at once, so the cashier sees the result.
        val zoomText = TextView(this).apply {
            textSize = 20f
            gravity = android.view.Gravity.CENTER
            minWidth = (72 * resources.displayMetrics.density).toInt()
        }
        val zoomOut = Button(this).apply { text = "−"; textSize = 22f }
        val zoomIn = Button(this).apply { text = "+"; textSize = 22f }
        val zoomReset = Button(this).apply { text = "100%"; isAllCaps = false }
        fun showZoom() {
            val z = zoomPercent()
            zoomText.text = "$z%"
            zoomOut.isEnabled = z > ZOOM_MIN
            zoomIn.isEnabled = z < ZOOM_MAX
        }
        fun changeZoom(direction: Int) {
            setZoom(stepZoom(zoomPercent(), direction))
            showZoom()
        }
        zoomOut.setOnClickListener { changeZoom(-1) }
        zoomIn.setOnClickListener { changeZoom(1) }
        zoomReset.setOnClickListener { changeZoom(0) }
        showZoom()
        val zoomRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            addView(zoomOut)
            addView(zoomText)
            addView(zoomIn)
            addView(zoomReset)
        }

        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
            addView(label("Screen size (zoom) — cashier screen only, changes at once"))
            addView(zoomRow)
            addView(label("Cashier screen URL (main_url)"))
            addView(mainField)
            addView(label("Customer screen URL (customer_url)"))
            addView(customerField)
            addView(label("Customer screen now: ${effectiveCustomerUrl().ifBlank { "(black until a store opens)" }}"))
            addView(label("Customer displays found: ${presentationDisplays().size}"))
        }

        // Update to latest version: check GitHub → confirm → download (with progress) → Android's
        // own "Update this app?" → the app reopens by itself (UpdateReceiver).
        val updateStatus = label("")
        val updateBar = android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = android.view.View.GONE
        }
        val updateButton = Button(this).apply { isAllCaps = false }
        fun showUpdate(st: AppUpdater.State) {
            val v = st.latest?.version
            val mb = { n: Long -> "${n / 1_048_576} MB" }
            updateStatus.text = when (st.phase) {
                AppUpdater.Phase.IDLE -> "Ultra POS for Android ${BuildConfig.VERSION_NAME}"
                AppUpdater.Phase.CHECKING -> "Checking for a newer version…"
                AppUpdater.Phase.CURRENT -> "You have the latest version (${BuildConfig.VERSION_NAME})."
                AppUpdater.Phase.AVAILABLE -> "Version $v is available (this is ${BuildConfig.VERSION_NAME}). The app closes for a moment while it installs, then opens again. Settings are kept."
                AppUpdater.Phase.DOWNLOADING -> if (st.total > 0) "Downloading $v… ${mb(st.received)} of ${mb(st.total)}" else "Downloading $v…"
                AppUpdater.Phase.READY -> "Version $v is downloaded. Tap Install."
                AppUpdater.Phase.INSTALLING -> "Installing $v. Tap Update when Android asks; the app opens again by itself."
                AppUpdater.Phase.ERROR -> st.error ?: "The update did not work. Try again."
            }
            updateBar.visibility = if (st.phase == AppUpdater.Phase.DOWNLOADING) android.view.View.VISIBLE else android.view.View.GONE
            if (st.total > 0) updateBar.progress = ((st.received * 100) / st.total).toInt()
            updateButton.isEnabled = st.phase !in setOf(AppUpdater.Phase.CHECKING, AppUpdater.Phase.DOWNLOADING, AppUpdater.Phase.INSTALLING)
            updateButton.text = when (st.phase) {
                AppUpdater.Phase.AVAILABLE -> "Install $v now"
                AppUpdater.Phase.READY -> "Install $v"
                AppUpdater.Phase.ERROR -> "Try again"
                AppUpdater.Phase.CHECKING -> "Checking…"
                else -> "Update to latest version"
            }
        }
        AppUpdater.listener = { st -> mainHandler.post { showUpdate(st) } }
        val app = applicationContext
        updateButton.setOnClickListener {
            when (AppUpdater.state.phase) {
                AppUpdater.Phase.AVAILABLE, AppUpdater.Phase.READY -> {
                    // Android asks once to allow this app to install updates.
                    if (!AppUpdater.ensureInstallAllowed(this)) {
                        Toast.makeText(this, "Turn on \"Allow from this source\" for Ultra POS, come back, and tap Install again.", Toast.LENGTH_LONG).show()
                    } else {
                        updateThread.execute {
                            if (AppUpdater.download(app).phase == AppUpdater.Phase.READY) AppUpdater.install(app)
                        }
                    }
                }
                else -> updateThread.execute { AppUpdater.check(BuildConfig.VERSION_NAME) }
            }
        }
        showUpdate(AppUpdater.state)
        form.addView(updateStatus)
        form.addView(updateBar)
        form.addView(updateButton)

        // The store PC got a new address (or the saved one has https://): look for it on this Wi-Fi.
        form.addView(Button(this).apply {
            text = "Find store server on this Wi-Fi"
            isAllCaps = false
            setOnClickListener { button ->
                val typed = normalizeUrl(mainField.text.toString())
                val btn = button as Button
                btn.isEnabled = false
                btn.text = "Searching this Wi-Fi…"
                finderThread.execute {
                    val found = ServerFinder.find(this@MainActivity, typed)
                    mainHandler.post {
                        btn.isEnabled = true
                        btn.text = "Find store server on this Wi-Fi"
                        if (found == null) {
                            Toast.makeText(this@MainActivity, "No store server found. Check that the store PC is on and this terminal is on the same Wi-Fi.", Toast.LENGTH_LONG).show()
                        } else {
                            mainField.setText(ServerFinder.withOrigin(typed, found.origin))
                            Toast.makeText(this@MainActivity, "Store server found: ${found.origin}. Tap Save & reload.", Toast.LENGTH_LONG).show()
                        }
                    }
                }
            }
        }, form.indexOfChild(mainField) + 1)

        // A kitchen tablet: open the kitchen display (Settings → Open kitchen display), then
        // make it the page the app always starts on.
        val current = startPageFor(mainWebView.url, mainUrl())
        if (current != null) {
            form.addView(Button(this).apply {
                text = "Open this page every time the app starts"
                isAllCaps = false
                setOnClickListener {
                    prefs.edit().putString(PREF_MAIN_URL, current).apply()
                    mainField.setText(current)
                    Toast.makeText(this@MainActivity, "The app now starts on this page", Toast.LENGTH_LONG).show()
                    urlDialog?.dismiss()
                }
            }, 0)
            form.addView(label("This page: $current"), 0)
        }

        urlDialog = AlertDialog.Builder(this)
            .setTitle("Screen URLs")
            .setView(android.widget.ScrollView(this).apply { addView(form) })
            .setPositiveButton("Save & reload") { _, _ ->
                prefs.edit()
                    .putString(PREF_MAIN_URL, normalizeUrl(mainField.text.toString()))
                    .putString(PREF_CUSTOMER_URL, normalizeUrl(customerField.text.toString()))
                    .apply()
                reloadBothScreens()
            }
            .setNeutralButton("Reload") { _, _ -> reloadBothScreens() }
            .setNegativeButton("Cancel", null)
            .setOnDismissListener { enterImmersive(); urlDialog = null; AppUpdater.listener = null }
            .show()
    }

    private fun reloadBothScreens() {
        webBridge?.attach(mainWebView) // the cashier URL (and so the trusted site) may have changed
        mainWebView.loadUrl(mainUrl())
        val presentation = customerPresentation
        if (presentation != null) presentation.load(effectiveCustomerUrl()) else refreshPresentation()
    }

    /**
     * With customer_url blank, the rear screen follows the cashier: once the main WebView is on
     * /store/<id>/…, the customer screen loads that store's /store/<id>/second-screen page
     * (myenterprisex SecondScreenPage, fed by the cashier tab through shared localStorage).
     */
    private fun onCashierUrlChanged(url: String) {
        if (isPosUrl(url)) lastCashierUrl = url
        val derived = secondScreenUrlFor(url) ?: return
        if (derived == autoCustomerUrl) return
        autoCustomerUrl = derived
        if (customerUrl().isBlank()) customerPresentation?.load(derived)
    }

    private fun effectiveCustomerUrl(): String = customerUrl().ifBlank { autoCustomerUrl.orEmpty() }

    // ---------------------------------------------------------------- customer display

    private fun presentationDisplays(): Array<Display> =
        displayManager.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION)

    /** Shows, moves or removes the customer Presentation to match the connected displays. */
    private fun refreshPresentation() {
        if (isFinishing || isDestroyed) return
        if (!inForeground) {
            dismissPresentation()
            return
        }
        val target = presentationDisplays().firstOrNull()
        val current = customerPresentation

        if (target == null) {
            dismissPresentation()
            return
        }
        if (current != null && current.isShowing && current.display.displayId == target.displayId) {
            return
        }
        dismissPresentation()
        customerPresentation = showPresentation(target)
    }

    private fun showPresentation(display: Display): CustomerPresentation? {
        // With "Display over other apps" granted, the overlay window type is more reliable on
        // Rockchip firmware. (It is still closed whenever the cashier leaves the app.) Fall back to a plain
        // Presentation if the firmware rejects the overlay type.
        val useOverlay = Settings.canDrawOverlays(this)
        return try {
            CustomerPresentation(this, display, useOverlay).also { it.show() }
        } catch (e: WindowManager.InvalidDisplayException) {
            Log.w(TAG, "Customer display ${display.displayId} went away", e)
            null
        } catch (e: RuntimeException) {
            if (!useOverlay) {
                Log.e(TAG, "Could not show customer display", e)
                null
            } else {
                Log.w(TAG, "Overlay presentation rejected, retrying as plain presentation", e)
                try {
                    CustomerPresentation(this, display, false).also { it.show() }
                } catch (e2: RuntimeException) {
                    Log.e(TAG, "Could not show customer display", e2)
                    null
                }
            }
        }
    }

    private fun dismissPresentation() {
        customerPresentation?.let {
            try {
                it.dismiss()
            } catch (e: RuntimeException) {
                Log.w(TAG, "Dismiss failed", e)
            }
        }
        customerPresentation = null
    }

    private inner class CustomerPresentation(
        outer: Context,
        display: Display,
        private val asOverlay: Boolean,
    ) : Presentation(outer, display) {

        var webView: WebView? = null
            private set

        override fun onCreate(savedInstanceState: Bundle?) {
            super.onCreate(savedInstanceState)
            window?.apply {
                if (asOverlay) setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY)
                addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                setBackgroundDrawableResource(android.R.color.black)
            }
            // Build the WebView with the Presentation's context so it gets the
            // customer screen's size and density, not the cashier screen's.
            val view = createWebView(context, customerScreen = true, onGone = {
                // The page's renderer died: start the customer screen over instead of a white screen.
                mainHandler.post {
                    if (customerPresentation === this@CustomerPresentation) {
                        dismissPresentation()
                        refreshPresentation()
                    }
                }
            })
            webView = view
            setContentView(view)
            window?.let { hideSystemBars(it, view) }
            load(effectiveCustomerUrl())
        }

        fun load(url: String) {
            val view = webView ?: return
            if (url.isBlank()) {
                // No customer URL yet: show black instead of mirroring the cashier screen.
                view.loadDataWithBaseURL(null, BLANK_PAGE, "text/html", "utf-8", null)
            } else {
                view.loadUrl(url)
            }
        }

        override fun onStop() {
            webView?.let { destroyWebView(it) }
            webView = null
            super.onStop()
        }
    }

    // ---------------------------------------------------------------- overlay permission

    private fun maybePromptOverlayPermission() {
        if (overlayPromptShown || Settings.canDrawOverlays(this)) return
        if (prefs.getBoolean(PREF_OVERLAY_DECLINED, false)) return
        overlayPromptShown = true
        AlertDialog.Builder(this)
            .setTitle("Allow customer display")
            .setMessage(
                "To keep the customer screen showing reliably, turn on " +
                    "\"Display over other apps\" for ${getString(R.string.app_name)}."
            )
            .setPositiveButton("Open settings") { _, _ ->
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:$packageName"),
                )
                try {
                    startActivity(intent)
                } catch (e: ActivityNotFoundException) {
                    Log.w(TAG, "No overlay settings screen on this firmware", e)
                }
            }
            .setNegativeButton("Not now", null)
            .setNeutralButton("Don't ask again") { _, _ ->
                prefs.edit().putBoolean(PREF_OVERLAY_DECLINED, true).apply()
            }
            .setOnDismissListener { enterImmersive() }
            .show()
    }

    // ---------------------------------------------------------------- WebView setup

    private fun createCashierWebView(): WebView = createWebView(
        this,
        onGone = { mainHandler.post { recoverCashier() } },
        chromeClient = webBridge?.chromeClient(),
        onPageStarted = { url ->
            webBridge?.onPageStarted()
            if (url?.startsWith("http") == true) armBlankCheck(STUCK_LOADING_MS)
        },
        onPageFinished = { url -> if (url?.startsWith("http") == true) armBlankCheck(BLANK_AFTER_FINISH_MS) },
        onServerUnreachable = { recoverConnection("the store server didn't answer", blank = false) },
        onLocalCertRejected = { url -> onLocalCertRejected(url) },
    ) { url -> onCashierUrlChanged(url) }

    // ---------------------------------------------------------------- black-screen watchdog

    private fun armBlankCheck(delayMs: Long) {
        mainHandler.removeCallbacks(blankCheck)
        mainHandler.postDelayed(blankCheck, delayMs)
    }

    /**
     * Chill-Out 2026-12-09: the cashier screen stayed black although the store server was
     * up, until "Save & reload". A page that never finishes, or finishes with nothing on it
     * (a half-saved copy opened while the server was out of reach), is reloaded from the
     * server here; a store server that moved is found first.
     */
    private fun checkCashierShowing() {
        if (isFinishing || isDestroyed || !inForeground) return
        val url = mainWebView.url ?: return
        if (!url.startsWith("http")) return // our own "didn't open" page retries by itself
        if (mainWebView.progress < 100) {
            // Only a store PC on this Wi-Fi should answer this slowly; the cloud may just be slow.
            if (ServerFinder.isLocalServerUrl(url)) recoverConnection("the page didn't finish loading", blank = true)
            else armBlankCheck(STUCK_LOADING_MS)
            return
        }
        mainWebView.evaluateJavascript(BLANK_PROBE) { result ->
            if (result == "true") recoverConnection("the page is blank", blank = true)
        }
    }

    /**
     * Checks the saved server (and, for a store PC, looks for it on this Wi-Fi), then reopens
     * the cashier's page from the server. [blank]: the screen shows nothing right now.
     */
    private fun recoverConnection(reason: String, blank: Boolean) {
        val now = SystemClock.elapsedRealtime()
        if (finding) return
        if (now - lastRecoverAt < RECOVER_GAP_MS) {
            // Checked a moment ago: look at the screen again once the gap is over.
            if (blank) armBlankCheck(RECOVER_GAP_MS - (now - lastRecoverAt) + 1_000L)
            return
        }
        val saved = mainUrl()
        val local = ServerFinder.isLocalServerUrl(saved)
        if (!local && !blank) return
        if (!local && !hasInternet()) return // the cloud POS can't load anyway; its offline copy decides
        finding = true
        lastRecoverAt = now
        Log.w(TAG, "Cashier screen: $reason; checking ${if (local) "the store server" else "the page"}")
        val page = lastCashierUrl?.takeIf { isPosUrl(it) } ?: saved
        finderThread.execute {
            val found = if (local) ServerFinder.find(this, saved) else null
            mainHandler.post {
                finding = false
                if (isFinishing || isDestroyed) return@post
                when {
                    local && found == null -> {
                        Log.w(TAG, "No store server answers on this network")
                        if (blank) {
                            mainWebView.loadDataWithBaseURL(null, offlinePageHtml(page, false, "The store server isn't answering on this Wi-Fi. Check that the store PC is on."), "text/html", "utf-8", null)
                        } else {
                            armBlankCheck(BLANK_AFTER_FINISH_MS) // the saved copy may not show anything
                        }
                    }
                    found != null && found.moved -> {
                        val next = ServerFinder.withOrigin(page, found.origin)
                        moveServer(found.origin)
                        Toast.makeText(this, "Store server found at ${found.origin}", Toast.LENGTH_LONG).show()
                        reloadFresh(next)
                    }
                    else -> reloadFresh(page)
                }
            }
        }
    }

    /** Saves [origin] as the store server's address, keeping each screen's page. */
    private fun moveServer(origin: String) {
        val old = PosWebBridge.originOf(mainUrl())
        val edit = prefs.edit().putString(PREF_MAIN_URL, ServerFinder.withOrigin(mainUrl(), origin))
        val customer = customerUrl()
        if (customer.isNotBlank() && PosWebBridge.originOf(customer) == old) {
            edit.putString(PREF_CUSTOMER_URL, ServerFinder.withOrigin(customer, origin))
        }
        edit.apply()
        lastCashierUrl = lastCashierUrl?.let { ServerFinder.withOrigin(it, origin) }
        webBridge?.attach(mainWebView) // the trusted site changed
        if (customer.isNotBlank()) customerPresentation?.load(effectiveCustomerUrl())
    }

    /** Opens [url] from the server, not from the copy saved on the terminal. */
    private fun reloadFresh(url: String) {
        mainWebView.settings.cacheMode = WebSettings.LOAD_NO_CACHE
        mainWebView.loadUrl(url)
    }

    /**
     * The store server's own certificate isn't trusted by the terminal, so an https:// store
     * address shows a black page. The server answers http:// on the same port: use that.
     */
    private fun onLocalCertRejected(url: String) {
        val saved = mainUrl()
        if (PosWebBridge.originOf(url) != PosWebBridge.originOf(saved)) return
        val origin = ServerFinder.httpOrigin(saved) ?: return
        Log.w(TAG, "Store server certificate not trusted; switching to $origin")
        val page = lastCashierUrl?.takeIf { isPosUrl(it) } ?: saved
        moveServer(origin)
        Toast.makeText(this, "Opening the store server over http ($origin)", Toast.LENGTH_LONG).show()
        mainWebView.loadUrl(ServerFinder.withOrigin(page, origin))
    }

    /**
     * The cashier page's renderer died (crash, or Android reclaimed it while the app was in the
     * background). Without this the WebView stays white, or the whole app is killed. Build a
     * fresh WebView and reopen the page the cashier was on; the POS keeps its own offline data.
     */
    private fun recoverCashier() {
        if (isFinishing || isDestroyed) return
        val url = lastCashierUrl ?: mainUrl()
        Log.w(TAG, "Cashier page stopped; reopening $url")
        val old = mainWebView
        mainWebView = createCashierWebView()
        printerBridge?.attach(mainWebView)
        webBridge?.attach(mainWebView)
        destroyWebView(old) // also takes it out of zoomFrame
        zoomFrame.addView(mainWebView)
        enterImmersive()
        mainWebView.loadUrl(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(
        context: Context,
        customerScreen: Boolean = false,
        onGone: (() -> Unit)? = null,
        chromeClient: WebChromeClient? = null,
        onPageStarted: ((String?) -> Unit)? = null,
        onPageFinished: ((String?) -> Unit)? = null,
        onServerUnreachable: (() -> Unit)? = null,
        onLocalCertRejected: ((String) -> Unit)? = null,
        onUrlChanged: ((String) -> Unit)? = null,
    ): WebView = WebView(context).apply {
        layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        setBackgroundColor(Color.BLACK)
        isFocusable = true
        isFocusableInTouchMode = true

        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            javaScriptCanOpenWindowsAutomatically = true
            // A popup (window.open, target=_blank) becomes a separate window the app handles,
            // instead of replacing this page with a blank (black) one.
            setSupportMultipleWindows(true)
            loadWithOverviewMode = true
            useWideViewPort = true
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
        }

        val webView = this
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }

        webChromeClient = chromeClient ?: object : WebChromeClient() {
            // The customer screen opens no popups; the page stays as it is.
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message) = false
        }
        webViewClient = object : WebViewClient() {
            /** True while a failed POS page is being reopened from the terminal's saved copy. */
            private var fromSavedCopy = false

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (fromSavedCopy && url != null && url.startsWith("http")) {
                    fromSavedCopy = false
                    view.settings.cacheMode = WebSettings.LOAD_DEFAULT // later loads get fresh pages again
                } else if (view.settings.cacheMode == WebSettings.LOAD_NO_CACHE && url?.startsWith("http") == true) {
                    view.settings.cacheMode = WebSettings.LOAD_DEFAULT // after a fresh reload
                }
                onPageFinished?.invoke(url)
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel() // never open a page whose certificate isn't trusted
                val url = error.url ?: return
                Log.w(TAG, "Certificate not trusted for $url (${error.primaryError})")
                if (url.startsWith("https://") && ServerFinder.isLocalServerUrl(url)) {
                    onLocalCertRejected?.invoke(url)
                }
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                onPageStarted?.invoke(url)
            }

            // Fires for full loads and SPA pushState navigations alike.
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (url != null) onUrlChanged?.invoke(url)
            }

            // First start with no internet: nothing of the POS is saved yet, so say so and
            // retry by itself. Once it has loaded once, the web app's own offline copy opens.
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                val url = request.url?.toString() ?: return
                if (!request.isForMainFrame || !url.startsWith("http")) return
                Log.w(TAG, "Could not load $url: ${error.errorCode} ${error.description}")
                if (!customerScreen && !isPosUrl(url)) {
                    // A link to another site (a file download, a payment page) failed inside the POS
                    // screen. Open it in the browser and bring the POS back, instead of a page that
                    // keeps retrying that link (1.0.8 got stuck on "Please connect to the internet").
                    openInBrowser(url)
                    view.loadUrl(lastCashierUrl ?: mainUrl())
                    return
                }
                // The POS page didn't load: open the copy already saved on the terminal first.
                // Only when there is none does the app show a message.
                if (!customerScreen && ServerFinder.isLocalServerUrl(url)) onServerUnreachable?.invoke()
                if (!fromSavedCopy) {
                    fromSavedCopy = true
                    view.settings.cacheMode = WebSettings.LOAD_CACHE_ELSE_NETWORK
                    view.loadUrl(url)
                    return
                }
                fromSavedCopy = false
                view.settings.cacheMode = WebSettings.LOAD_DEFAULT
                // Online but the POS didn't load: say what went wrong instead of "connect to the internet".
                val problem = if (hasInternet()) "${error.description} (${error.errorCode})" else null
                view.loadDataWithBaseURL(null, offlinePageHtml(url, customerScreen, problem), "text/html", "utf-8", null)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w(TAG, "WebView renderer gone (crashed=${detail.didCrash()}, customer=$customerScreen)")
                val recover = onGone ?: return false
                recover()
                return true
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                return when (uri.scheme?.lowercase()) {
                    "http", "https", "about", "data", "blob", "javascript" -> false
                    else -> {
                        // tel:, mailto:, intent: etc. go to the matching Android app.
                        try {
                            view.context.startActivity(Intent(Intent.ACTION_VIEW, uri))
                        } catch (e: ActivityNotFoundException) {
                            Log.w(TAG, "No app for $uri", e)
                        }
                        true
                    }
                }
            }
        }
    }

    private fun destroyWebView(view: WebView) {
        (view.parent as? ViewGroup)?.removeView(view)
        view.stopLoading()
        view.webChromeClient = null
        view.destroy()
    }

    // ---------------------------------------------------------------- helpers

    private fun enterImmersive() = hideSystemBars(window, window.decorView)

    private fun hideSystemBars(window: android.view.Window, view: android.view.View) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, view).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    /** True for pages of the cashier URL's own site (the POS), false for any other site. */
    private fun isPosUrl(url: String): Boolean {
        val origin = PosWebBridge.originOf(url) ?: return false
        return origin == PosWebBridge.originOf(mainUrl())
    }

    private fun hasInternet(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun openInBrowser(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "No browser for $url", e)
        }
    }

    private fun mainUrl(): String =
        prefs.getString(PREF_MAIN_URL, null)?.takeIf { it.isNotBlank() } ?: DEFAULT_MAIN_URL

    private fun customerUrl(): String = prefs.getString(PREF_CUSTOMER_URL, null) ?: DEFAULT_CUSTOMER_URL

    private fun zoomPercent(): Int = clampZoom(prefs.getInt(PREF_ZOOM, 100))

    /** Saves the cashier screen's zoom and applies it at once. The customer screen stays at 100%. */
    private fun setZoom(percent: Int) {
        val z = clampZoom(percent)
        prefs.edit().putInt(PREF_ZOOM, z).apply()
        zoomFrame.zoom = z / 100f
        Log.i(TAG, "Cashier zoom $z%")
    }

    companion object {
        private const val TAG = "DualScreen"

        const val PREFS_NAME = "dual_screen"
        const val PREF_MAIN_URL = "main_url"
        const val PREF_CUSTOMER_URL = "customer_url"
        private const val PREF_OVERLAY_DECLINED = "overlay_prompt_declined"
        const val PREF_ZOOM = "zoom_percent"

        /** Cashier screen zoom, in percent: 50 to 200, in steps of 10. */
        const val ZOOM_MIN = 50
        const val ZOOM_MAX = 200
        private const val ZOOM_STEP = 10

        fun clampZoom(percent: Int): Int =
            (Math.round(percent / ZOOM_STEP.toFloat()) * ZOOM_STEP).coerceIn(ZOOM_MIN, ZOOM_MAX)

        /** One step bigger (+1) or smaller (-1); 0 goes back to 100%. */
        fun stepZoom(current: Int, direction: Int): Int =
            if (direction == 0) 100 else clampZoom(clampZoom(current) + Integer.signum(direction) * ZOOM_STEP)

        const val DEFAULT_MAIN_URL = "https://system.caltiger.ai"
        /** Empty = follow the cashier's store (see [secondScreenUrlFor]). */
        const val DEFAULT_CUSTOMER_URL = ""

        private val STORE_PATH = Regex("^(https?://[^/?#]+)/store/([^/?#]+)")

        /**
         * "https://system.caltiger.ai/store/abc/pos?x=1" → "https://system.caltiger.ai/store/abc/second-screen".
         * Null when the cashier isn't inside a store yet (sign-in page, store picker).
         */
        /**
         * The page the cashier screen is on, offered as the page the app starts on (a kitchen
         * tablet on the kitchen display). Only a POS page that isn't the start page already.
         */
        fun startPageFor(pageUrl: String?, mainUrl: String): String? {
            val url = pageUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (!PosWebBridge.opensInApp(url, mainUrl)) return null
            return url.takeIf { it.trimEnd('/') != mainUrl.trim().trimEnd('/') }
        }

        fun secondScreenUrlFor(url: String): String? {
            val m = STORE_PATH.find(url) ?: return null
            return "${m.groupValues[1]}/store/${m.groupValues[2]}/second-screen"
        }

        private const val HOTSPOT_DP = 80
        private const val HOTSPOT_TAPS = 5
        private const val HOTSPOT_WINDOW_MS = 3_000L

        private const val STATE_CASHIER_URL = "cashier_url"

        /** A page still loading this long is stuck. */
        private const val STUCK_LOADING_MS = 25_000L
        /** A finished page still showing nothing this long is blank. */
        private const val BLANK_AFTER_FINISH_MS = 8_000L
        /** At most one server check / reload this often, so a server that's off isn't hammered. */
        private const val RECOVER_GAP_MS = 30_000L
        /** "true" when the page shows nothing: an empty React root, or a body with no text or pictures. */
        const val BLANK_PROBE = "(function(){var b=document.body;if(!b)return true;" +
            "var r=document.getElementById('root');if(r)return r.childElementCount===0;" +
            "return b.innerText.trim().length===0&&!b.querySelector('img,svg,canvas,video,iframe,input,button')})()"
        private const val BLANK_PAGE = "<html><body style=\"margin:0;background:#000\"></body></html>"

        /** A JS string literal that is also safe inside an HTML <script>. */
        fun jsString(s: String): String = buildString {
            append('"')
            for (c in s) {
                if (c.isLetterOrDigit() && c.code < 128 || c in ":/.?=-_~#%+,;@!*()[]$") append(c)
                else append("\\u%04x".format(c.code))
            }
            append('"')
        }

        /**
         * Shown when the POS can't load and nothing is saved on the terminal yet. It opens
         * [url] by itself once the connection is back. The customer screen gets a quiet line.
         */
        fun offlinePageHtml(url: String, customerScreen: Boolean, problem: String? = null): String {
            val body = if (customerScreen) {
                "<h1 class=\"quiet\">Waiting for the internet…</h1>"
            } else if (problem != null) {
                "<h1>Ultra POS didn't open</h1>" +
                    "<p>The terminal is online, but the POS page didn't load. This screen tries again by itself.</p>" +
                    "<button onclick=\"retry()\">Try again</button>" +
                    "<p class=\"why\">Reason: ${htmlEscape(problem)}</p>"
            } else {
                "<h1>Please connect to the internet</h1>" +
                    "<p>Ultra POS needs the internet once to download your store's data. " +
                    "After that it keeps working even when the internet is down.</p>" +
                    "<p>Check the Wi-Fi or network cable. This screen opens the POS by itself " +
                    "as soon as the connection is back.</p>" +
                    "<button onclick=\"retry()\">Try again</button>"
            }
            return """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html,body{margin:0;height:100%;background:#0b0b0c;color:#f2f2f2;font:16px/1.5 sans-serif}
.w{height:100%;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;text-align:center}
.c{max-width:520px}h1{font-size:24px;margin:0 0 12px}p{margin:0 0 12px;color:#c9c9cc}
h1.quiet{font-size:18px;font-weight:400;color:#8a8a8e}
p.why{margin-top:20px;font-size:13px;color:#8a8a8e}
button{margin-top:12px;font:inherit;font-weight:600;padding:12px 28px;min-height:48px;border-radius:8px;border:0;background:#2563eb;color:#fff}
</style></head><body><div class="w"><div class="c">$body</div></div>
<script>
var target=${jsString(url)};
function retry(){location.replace(target);}
window.addEventListener('online',function(){setTimeout(retry,1000);});
setInterval(function(){if(navigator.onLine)retry();},${if (problem != null) 10000 else 15000});
</script></body></html>"""
        }

        fun htmlEscape(s: String): String =
            s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

        /**
         * Adds a scheme when someone pastes a bare host: https:// for "system.caltiger.ai",
         * http:// for local dev hosts like "192.168.1.20:5173" or "localhost:5173".
         */
        fun normalizeUrl(raw: String): String {
            val url = raw.trim()
            if (url.isEmpty() || url.contains("://") || url.startsWith("about:") || url.startsWith("data:")) {
                return url
            }
            val host = url.substringBefore('/').substringBefore(':')
            val isLocal = host == "localhost" ||
                Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(host) ||
                host.endsWith(".local")
            return (if (isLocal) "http://" else "https://") + url
        }
    }
}
