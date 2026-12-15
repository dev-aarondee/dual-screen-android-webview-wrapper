# dual-screen-android-webview-wrapper

A thin Android shell that runs the Ultra POS web app (myenterprisex) on the
**LogicOwl OJ-D3 Mini** (RK3568, Android 11–14), with a different web page on each screen:

| Screen | Android display | Shows |
|---|---|---|
| 10.1" cashier touchscreen | Display 0 | `main_url` (default `https://system.caltiger.ai`) |
| 4.5" rear customer screen | first `DISPLAY_CATEGORY_PRESENTATION` display | `customer_url`; blank (the default) follows the cashier's store |

**Customer screen, automatic:** while `customer_url` is blank and the cashier screen is on
`/store/<id>/…`, the rear screen loads `/store/<id>/second-screen`. That is the existing
Ultra POS customer display, `SecondScreenPage`, which shows the cart, the checkout bill, the
payment and change, and the idle ad. The cashier page feeds it through `localStorage`, which both
screens share because they run in one app, so it needs no server round-trip. It stays black until
a store is open, for example on the sign-in page. To force a specific page, type it into the
customer URL field instead.

No web files are packed into the APK. Both screens load live URLs, so a web deploy
reaches the terminal without a new APK.

## What it does

- Two WebViews in one app process. Pages from the same origin share `localStorage`,
  IndexedDB, service workers and `BroadcastChannel`, so the cashier page can drive the customer page.
- The customer screen follows the hardware: it appears when the display connects and closes cleanly when it disconnects.
- Tap the **top-left corner (80×80 dp) 5 times within 3 seconds** to open the *Screen URLs*
  dialog. Paste new URLs and tap **Save & reload**. The URLs are saved in SharedPreferences and survive restarts.
  Typing a bare host is fine: `system.caltiger.ai` becomes `https://…`, and `192.168.1.20:5173` becomes `http://…`.
  The taps still reach the web page, so a menu button in that corner keeps working.
- **Screen size (zoom)** in the same dialog: **−** / **+** in steps of 10% (50% to 200%), **100%** to reset.
  It changes the cashier screen at once and is saved; the customer screen stays at 100%. The page
  reflows to fit, like a browser's zoom, so nothing is cut off at the bottom.
- **Update to latest version** in the same dialog (1.0.15+): checks the [Releases](../../releases) page,
  downloads the newest APK (a copy already downloaded is reused), and Android asks **Update this app?**.
  The first time, Android asks to allow installing from Ultra POS: turn on **Allow from this source**,
  go back and tap **Install** again. The app opens again by itself; settings are kept.
- Full screen with no status or navigation bars, and the screen stays on. Back goes back in WebView
  history and never closes the app.
- On first launch it asks for **Display over other apps**. With that permission on, the customer
  screen uses an overlay window, which is more reliable on Rockchip firmware. Without it, the app falls back to a normal `Presentation`.
- `http://` dev servers and mixed content are allowed for testing.

## Build the APK on GitHub (no Android Studio needed)

1. Push this repo to GitHub, for example:
   ```sh
   gh repo create dual-screen-android-webview-wrapper --private --source . --push
   ```
2. Every push runs **Actions → Build APK**. To run it by hand, open the
   **Actions** tab, pick **Build APK**, and click **Run workflow**.
3. When the run is green, open it and download **app-debug** under *Artifacts*.
   It is a zip that holds `app-debug.apk`.

To build locally instead, you need JDK 17 and the Android SDK (platform 34):
```sh
./gradlew assembleDebug   # → app/build/outputs/apk/debug/app-debug.apk
```

## Install on the POS terminal

**Option A: USB / adb**
1. On the terminal, open **Settings → About tablet** and tap **Build number** 7 times. Then go to
   **Settings → System → Developer options** and turn on **USB debugging**.
2. Connect it to a computer and run `adb install -r app-debug.apk`.

**Option B: no computer**
1. Copy `app-debug.apk` to a USB stick, or download it on the terminal.
2. Open it with the Files app. Allow **Install unknown apps** for that app when asked, then tap **Install**.

**First run**
1. Open **Ultra POS**. When asked, tap **Open settings** and turn on **Display over other apps**, then go back.
2. Tap the top-left corner 5 times and set the cashier URL and the customer URL.
3. **Kitchen tablet (kitchen display only):** sign in, open POS Settings → **Open kitchen display**,
   tap the top-left corner 5 times and tap **Open this page every time the app starts**. The app then
   always opens on the kitchen display. To undo it, put the POS address back in the cashier URL field.
4. Optional: in Android settings, set Ultra POS to start on boot or pin it (screen pinning or your MDM's kiosk mode).

## Printing (built-in, USB and Bluetooth printers)

Android WebView has no Web Bluetooth or WebUSB, so the browser's printer pickers don't work inside an
app. Ultra POS does the printer I/O itself and gives the cashier page a small bridge
(`window.UltraPOSNative`). Ultra POS uses it automatically when it runs inside the app, so the store's
existing **Bluetooth** and **USB** printer settings and every print button keep working.

- **USB and the built-in printer.** In Ultra POS Settings → Printer, choose **USB**, then **Connect**.
  Pick the printer from the list and allow USB access when Android asks. Android asks again after each
  reboot, on the first print.
- **Bluetooth.** First pair the printer in **Android Settings → Bluetooth**. Then in Ultra POS choose
  **Bluetooth**, then **Connect**, and pick it. The app uses classic Bluetooth (SPP), which most
  receipt printers use. BLE-only printers are not supported yet.
- Only pages from the cashier URL's site can use the bridge.
- If the built-in printer doesn't show in the USB list, it is wired as a serial port, not USB, and
  needs the terminal maker's printer SDK. Tell us the model.

## Everything else the POS pages do (1.0.9)

A plain Android WebView can't print a page, save a file, open a popup or share. Before 1.0.9, pages that
printed (payslips, hotel folios, delivery slips, reports) replaced the cashier screen with a black page.
The app now speaks the same channel as the POS's own Android app (`window.UltraPosAndroid`), and fills
in the rest:

| On the POS page | In the app |
|---|---|
| Print button, auto-print, "Print" popups | Android's print screen (pick a printer, or Save as PDF); the POS page stays |
| Export (PDF, CSV, Excel, picture) | Saved to **Downloads** and opened |
| Links that open another site | Opened in the browser; the POS and its cart stay put |
| New-tab pages of the POS itself (Settings → **Open kitchen display**, the storefront) | Opened in the app, still signed in; **Back** returns to the POS (1.0.11; before, they opened the browser, which showed a login page or a bare link) |
| Upload a file or photo | Android's file picker, with the camera for photo inputs |
| Barcode scanner, attendance photo | Camera (Android asks once) |
| Check-in location | Location (Android asks once) |
| Share | Android's share sheet |
| NFC cards (read, write) | The terminal's NFC reader, if it has one |
| File download links | Android's downloader, into **Downloads** |

Only pages from the cashier URL's own site get these. While Android's print, camera or share screen is
open, the app counts as "left", so the customer screen goes dark until the cashier is back.

## No internet

The POS web app keeps its own offline copy, so once it has opened one time it works offline. On a
first start with no internet (nothing saved yet), both apps show **Please connect to the internet**
and open the POS by themselves as soon as the connection is back.

## Windows PC app (`desktop/`)

The same app for a Windows PC: **UltraPOS-Setup-x.y.z.exe** from the
[Releases](../../releases) page (tags `desktop-v*`). Windows may say "Windows protected your PC"
because the installer isn't code-signed yet: click **More info → Run anyway**.

- The cashier screen opens on the main monitor. The customer display opens full screen on the
  second monitor, following the cashier's store, the same as the terminal.
- Tap or click the top-left corner 5 times, or press **Ctrl+Shift+U**, for **Screen URLs**,
  *Open when this computer starts*, full screen, **Screen size (zoom)** and **Quit**. Keys: **F11** full screen,
  **F5** reload, **Ctrl +** / **Ctrl −** / **Ctrl 0** zoom the cashier screen (the customer screen stays at 100%).
- **Update to latest version** in Screen URLs (1.0.8+): checks the [Releases](../../releases) page,
  downloads the newest installer (checked against GitHub's SHA-256; a copy already downloaded is
  reused), closes the app, installs silently and opens it again. Queued receipts are kept.
  PCs on 1.0.7 or older need 1.0.8 installed by hand once.
- A log of failed loads, page crashes and print errors is kept at
  `%APPDATA%\Ultra POS\logs\ultrapos.log` (Screen URLs → **Open log folder**). It never holds
  receipt contents or anything staff type.
- Printing uses the same `window.UltraPOSNative` bridge. In the POS, the **USB** method lists the
  printers installed in Windows and sends receipts through the printer's own driver, so the
  driver stays and other apps can still print. A USB receipt printer that Windows has no driver for ("Driver is
  unavailable") is listed too, as *USB cable, printed directly*: receipts go straight to Windows'
  own USB printing port, again without installing or replacing any driver. The **Bluetooth** method lists paired Bluetooth
  printers by name ("GLPrinter (COM3)") and installed printers. Windows gives each paired printer
  two COM ports; only the outgoing one is listed, since the incoming one never reaches the printer.
  The "Driver is unavailable" printer Windows adds for it is not needed. Never replace the printer's driver (for
  example with Zadig). Each installed printer shows its port (an IP address or COM4) under its name.
- **Queued printing (1.0.7): LAN print servers and printers.** Screen URLs → **Printers…** (set a
  supervisor PIN the first time). Add each printer once: a **LAN print server** such as the Wavlink
  (LPR, port 515, queue `lp1`), a **LAN printer** (port 9100), or **Bluetooth, USB or COM**. Each can
  have a **backup printer** used while it is offline; those receipts say "via backup".
  - The cashier site hands receipts to `UltraPOSNative.printer.enqueue({jobId, printerId, type, data, copies})`.
    They are saved on this PC first (`%APPDATA%\Ultra POS\print-queue.db`), then sent one at a time in
    order. A printer that is off or unplugged is retried every 2, 5, 10, then 15 s until it answers;
    nothing is lost and nobody has to press anything. The same `jobId` twice never prints twice.
  - A receipt that may already have printed (the app closed mid-send, or the printer went quiet after
    taking it) prints again with a **REPRINT** line, so it is never silently doubled.
  - Each printer shows **Ready**, **Reconnecting** (failing under a minute) or **Offline**, with the
    reason in plain words, how many receipts are waiting, a **Print test page** button and a
    **Reprint** button on recent jobs. The cashier site gets the same states through
    `printer.onStatus(cb)` and `printer.getStatus(id)`.
  - **Export logs…** saves one text file with the printers, recent jobs and every print attempt
    (`print.log`) to send to support. It holds no receipt contents and no PIN.
- Build: push a change under `desktop/` and the **Build Windows app** workflow uploads the
  `ultrapos-windows` artifact. Local run: `cd desktop && npm install && npm start`; tests:
  `npm test`.

## Troubleshooting

- **The customer screen mirrors the cashier screen.** The app found no presentation display. The URL
  dialog shows *Customer displays found: N*. If N is 0, check that the rear screen is turned on in the
  terminal's display settings, which on some firmware is under *Dual screen*.
- **Debugging pages.** Debug builds allow remote inspection. Connect over USB and open
  `chrome://inspect` in desktop Chrome to see both WebViews.
- **Reset URLs.** Clear the app's storage in Android settings to go back to the defaults.

## Project layout

```
.github/workflows/build.yml                       CI: JDK 17 + Gradle → app-debug artifact
settings.gradle.kts, build.gradle.kts             AGP 8.5.2, Kotlin 1.9.24, Gradle 8.7 wrapper
app/build.gradle.kts                              minSdk 30, target/compile 34
app/src/main/AndroidManifest.xml
app/src/main/java/com/pos/dualscreen/MainActivity.kt
app/src/main/java/com/pos/dualscreen/NativePrinterBridge.kt   USB + Bluetooth printing for the page
app/src/main/java/com/pos/dualscreen/PosWebBridge.kt          print, save, links, share, uploads, camera, location
app/src/main/java/com/pos/dualscreen/NfcBridge.kt             NFC card read and write
desktop/src/print-queue.js                        queued printing: SQLite jobs, one worker per printer, health
desktop/src/lpr.js                                LPR (RFC 1179), raw 9100 and the TCP health check
desktop/src/printer-service.js, printer-config.js the cashier API, the Printers window, printers.json, PIN
```
