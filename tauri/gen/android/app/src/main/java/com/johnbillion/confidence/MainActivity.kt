package com.johnbillion.confidence

import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.johnbillion.confidence.device.DeviceState

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val content = findViewById<View>(android.R.id.content)
    // The WebView doesn't get the system bars or the keyboard as CSS insets, so the content view is
    // padded instead. The window background (the wallpaper's surface colour) shows behind the bars.
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    // Keep the system splash up until the web app has loaded its local data, so the first frame is
    // the real screen and not a blank one. Give up after a few seconds in case it never says so.
    val until = SystemClock.uptimeMillis() + 3_000
    content.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
      override fun onPreDraw(): Boolean {
        if (!DeviceState.ready && SystemClock.uptimeMillis() < until) {
          content.postDelayed({ content.invalidate() }, 50)
          return false
        }
        content.viewTreeObserver.removeOnPreDrawListener(this)
        return true
      }
    })
  }

  // After the process dies, a link (from a notification, say) recreates this activity with the task's
  // old intent and brings the link here, often before the deep-link plugin has loaded to hear it. Taking
  // it as the activity's intent means the plugin reads it when it loads.
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }
}
