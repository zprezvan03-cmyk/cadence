package app.cadence.player

import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import app.cadence.player.mobile.MediaJsBridge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  /**
   * WebView lifecycle countermeasure for background playback.
   *
   * `WryActivity.onPause()` always calls `mWebView.onPause()`, which suspends the WebView's
   * rendering/timer loop and — depending on the Android/WebView version — can pause HTML5
   * media. When Cadence is actively playing we re-resume the WebView immediately after
   * `super.onPause()` so the audio engine, rAF loop and queue timers keep running while the
   * app is in the background; `CadenceMediaService` (foreground, `mediaPlayback`) keeps the
   * process alive. `MediaJsBridge.playing` is maintained by the `media_update` command.
   */
  override fun onPause() {
    super.onPause()
    if (MediaJsBridge.playing) {
      MediaJsBridge.webView?.onResume()
    }
  }

  /**
   * Back button policy (mission UX): the renderer first gets a chance to consume the event
   * (close an overlay / pop in-app navigation). If nothing consumed it, playing goes to the
   * background (mini-player keeps running) and an idle app finishes normally.
   */
  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    val view = MediaJsBridge.webView
    if (view == null) {
      super.onBackPressed()
      return
    }
    val probe =
      "(function(){try{if(window.__cadenceHandleBack){return window.__cadenceHandleBack()?'1':'0'}}catch(e){}return '0'})();"
    view.evaluateJavascript(probe) { result ->
      runOnUiThread {
        val consumed = result == "\"1\"" || result == "1"
        if (!consumed) {
          if (MediaJsBridge.playing) {
            moveTaskToBack(false)
          } else {
            super@MainActivity.onBackPressed()
          }
        }
      }
    }
  }
}
