package com.pos.dualscreen

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.nfc.FormatException
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.Ndef
import android.nfc.tech.NdefFormatable
import android.os.Bundle
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

/**
 * NFC card reading and writing for the POS page, through window.UltraPosAndroid (the page turns
 * it into a Web NFC NDEFReader: myenterprisex src/lib/androidBridge.ts). Same behaviour as the
 * POS's own Android app (myenterprisex android/…/NfcBridge.java):
 *
 * - Reader mode is on while the app is in front, so Android never pops up "open this link?".
 * - Taps reach the page only while a reader on the page is scanning.
 * - A write goes only to the card the page just read (its serial is checked); it never waits
 *   for "the next card".
 *
 * On a terminal with no NFC chip, state() is "none" and the page says so.
 */
class NfcBridge(
    private val activity: Activity,
    private val emit: (JSONObject) -> Unit,
    private val onStateChanged: () -> Unit,
) : NfcAdapter.ReaderCallback {

    private val adapter: NfcAdapter? = NfcAdapter.getDefaultAdapter(activity)
    private val io = Executors.newSingleThreadExecutor()

    @Volatile private var scanning = false
    @Volatile private var lastTag: Tag? = null
    @Volatile private var lastTagAt = 0L
    private var resumed = false
    private var readerOn = false
    private var receiverOn = false

    /** NFC switched on or off from quick settings while the app stays in front. */
    private val stateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.getIntExtra(NfcAdapter.EXTRA_ADAPTER_STATE, NfcAdapter.STATE_OFF)) {
                NfcAdapter.STATE_ON -> { enableReader(); onStateChanged() }
                NfcAdapter.STATE_OFF -> { readerOn = false; onStateChanged() }
            }
        }
    }

    /** "none" (no NFC chip), "off" (switched off in settings) or "on". */
    fun state(): String = when {
        adapter == null -> "none"
        adapter.isEnabled -> "on"
        else -> "off"
    }

    fun onResume() {
        resumed = true
        if (adapter == null) return
        if (!receiverOn) {
            ContextCompat.registerReceiver(
                activity, stateReceiver,
                IntentFilter(NfcAdapter.ACTION_ADAPTER_STATE_CHANGED),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            receiverOn = true
        }
        enableReader()
        onStateChanged() // NFC may have been switched while the app was away
    }

    fun onPause() {
        resumed = false
        if (adapter == null) return
        if (receiverOn) {
            try { activity.unregisterReceiver(stateReceiver) } catch (_: IllegalArgumentException) {}
            receiverOn = false
        }
        try { adapter.disableReaderMode(activity) } catch (_: IllegalStateException) {}
        readerOn = false
    }

    fun destroy() {
        scanning = false
        io.shutdown()
    }

    /** Reader mode on (UI thread, app in front, NFC on); safe to call again. */
    private fun enableReader() {
        val a = adapter ?: return
        if (!resumed || readerOn || !a.isEnabled) return
        val extras = Bundle().apply { putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 250) }
        val flags = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
            NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V
        a.enableReaderMode(activity, this, flags, extras)
        readerOn = true
    }

    /** UI thread. A new page starts with its reader off. */
    fun setScanning(on: Boolean) {
        scanning = on
        if (on) enableReader()
    }

    override fun onTagDiscovered(tag: Tag) {
        lastTag = tag
        lastTagAt = System.currentTimeMillis()
        if (!scanning) return // nobody on the page is listening
        emit(JSONObject().put("type", "tag").put("serial", serialOf(tag.id)))
    }

    /** Write `recordsJson` ([{recordType, data}]) to the card with chip `serial`, if it is still there. */
    fun requestWrite(id: String, recordsJson: String, serial: String) {
        val message = try {
            toMessage(recordsJson)
        } catch (e: Exception) {
            return fail(id, "SyntaxError", "The app can only write a link or text to a card")
        }
        val tag = lastTag
        if (tag == null || System.currentTimeMillis() - lastTagAt > TAG_FRESH_MS) {
            return fail(id, "NetworkError", "Hold the card on the device again")
        }
        if (!serialOf(tag.id).equals(serial.trim(), ignoreCase = true)) {
            return fail(id, "NotFoundError", "That is a different card — hold the card you opened")
        }
        io.execute { write(tag, id, message) }
    }

    private fun write(tag: Tag, id: String, message: NdefMessage) {
        try {
            val ndef = Ndef.get(tag)
            if (ndef != null) {
                ndef.connect()
                try {
                    if (!ndef.isWritable) {
                        return fail(id, "NotSupportedError", "This card is locked (read-only), so it can't be rewritten — use a blank card")
                    }
                    if (message.toByteArray().size > ndef.maxSize) {
                        return fail(id, "NotSupportedError", "The link doesn't fit on this card")
                    }
                    ndef.writeNdefMessage(message)
                } finally {
                    try { ndef.close() } catch (_: IOException) {}
                }
                return ok(id)
            }
            val formatable = NdefFormatable.get(tag)
            if (formatable != null) {
                formatable.connect()
                try { formatable.format(message) } finally {
                    try { formatable.close() } catch (_: IOException) {}
                }
                return ok(id)
            }
            fail(id, "NotSupportedError", "This card can't hold a link (it isn't an NTAG / NFC Forum card)")
        } catch (e: IOException) {
            fail(id, "NetworkError", "The card moved away while writing — hold it still and try again")
        } catch (e: FormatException) {
            fail(id, "NotSupportedError", "This card couldn't be prepared for a link")
        } catch (e: SecurityException) {
            fail(id, "NetworkError", "The card was taken away — hold it on the device and try again")
        }
    }

    private fun ok(id: String) = emit(JSONObject().put("type", "write").put("id", id).put("ok", true))

    private fun fail(id: String, name: String, message: String) = emit(
        JSONObject().put("type", "write").put("id", id).put("ok", false).put("name", name).put("message", message),
    )

    companion object {
        /** How long after a tap the page may still write to that card (it must still be held there). */
        private const val TAG_FRESH_MS = 10_000L

        @Throws(JSONException::class)
        fun toMessage(recordsJson: String): NdefMessage {
            val arr = JSONArray(recordsJson)
            if (arr.length() == 0) throw JSONException("no records")
            val records = Array(arr.length()) { i ->
                val r = arr.getJSONObject(i)
                val data = r.optString("data")
                when (r.optString("recordType")) {
                    "url", "absolute-url" -> NdefRecord.createUri(data)
                    "text" -> NdefRecord.createTextRecord("en", data)
                    else -> throw JSONException("unsupported record")
                }
            }
            return NdefMessage(records)
        }

        /** Same shape as Chrome's Web NFC serialNumber: "04:a1:b2:…" in lower case. */
        fun serialOf(id: ByteArray): String = id.joinToString(":") { "%02x".format(it.toInt() and 0xff) }
    }
}
