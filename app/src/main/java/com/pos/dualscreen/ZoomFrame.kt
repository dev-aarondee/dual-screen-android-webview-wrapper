package com.pos.dualscreen

import android.content.Context
import android.view.View
import android.widget.FrameLayout
import kotlin.math.roundToInt

/**
 * Holds the cashier WebView and zooms it like a browser's page zoom.
 *
 * The WebView is laid out at (screen size / zoom) and drawn scaled by zoom from the top-left
 * corner, so it still fills the screen exactly. The page sees a smaller (or larger) screen, so
 * its own layout reflows to fit, and full-height layouts (100vh) still end at the bottom edge.
 * Android maps touches through the scale by itself. CSS zoom can't do this: it pushes
 * full-height pages past the bottom of the screen.
 */
class ZoomFrame(context: Context) : FrameLayout(context) {

    /** 1.0 = 100%. */
    var zoom: Float = 1f
        set(value) {
            if (field == value) return
            field = value
            requestLayout()
        }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        val height = MeasureSpec.getSize(heightMeasureSpec)
        setMeasuredDimension(width, height)
        val childWidth = MeasureSpec.makeMeasureSpec((width / zoom).roundToInt(), MeasureSpec.EXACTLY)
        val childHeight = MeasureSpec.makeMeasureSpec((height / zoom).roundToInt(), MeasureSpec.EXACTLY)
        for (i in 0 until childCount) getChildAt(i).measure(childWidth, childHeight)
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        for (i in 0 until childCount) {
            val child: View = getChildAt(i)
            child.layout(0, 0, child.measuredWidth, child.measuredHeight)
            child.pivotX = 0f
            child.pivotY = 0f
            child.scaleX = zoom
            child.scaleY = zoom
        }
    }
}
