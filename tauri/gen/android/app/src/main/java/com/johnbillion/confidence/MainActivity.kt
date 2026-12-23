package com.johnbillion.confidence

import android.content.Intent
import android.net.Uri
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
    setIntent(shareLink(intent))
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

  // Reuse the deep-link delivery path for cold starts and an already running WebView.
  // URLs arrive in EXTRA_TEXT too; leave the content intact for the session composer.
  private fun shareLink(intent: Intent): Intent {
    if (intent.action != Intent.ACTION_SEND || intent.type != "text/plain") return intent
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: return intent
    if (text.isBlank()) return intent
    val uri = Uri.Builder().scheme("confidence").authority("new")
      .appendQueryParameter("text", text).build()
    return Intent(intent).setAction(Intent.ACTION_VIEW).setData(uri).apply {
      removeExtra(Intent.EXTRA_TEXT)
    }
  }

  // After the process dies, a link (from a notification, say) recreates this activity with the task's
  // old intent and brings the link here, often before the deep-link plugin has loaded to hear it. Taking
  // it as the activity's intent means the plugin reads it when it loads.
  override fun onNewIntent(intent: Intent) {
    val link = shareLink(intent)
    setIntent(link)
    super.onNewIntent(link)
  }
}
