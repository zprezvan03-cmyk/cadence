package app.cadence.player.mobile

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import android.util.Log
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.BufferedReader
import java.io.InputStreamReader

private const val TAG = "Cadence"

@InvokeArg
class LogArgs {
  var level: String = "info"
  var message: String = ""
}

@InvokeArg
class OpenUrlArgs {
  lateinit var url: String
}

@InvokeArg
class MediaUpdateArgs {
  var active: Boolean = false
  var playing: Boolean = false
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var durationMs: Long = 0
  var positionMs: Long = 0
  var artworkPath: String? = null
  var shuffle: Boolean = false
  var repeat: String = "off"
}

/**
 * Kotlin → JS bridge for media transport events. The service and plugin push commands
 * (`play`, `pause`, `next`, `previous`, `seek`) into the renderer, which owns playback state.
 */
object MediaJsBridge {
  @Volatile
  var webView: WebView? = null

  /** Mirrors `MediaState.playing`; maintained by `mediaUpdate`, read by MainActivity. */
  @Volatile
  var playing: Boolean = false

  fun dispatch(command: String, arg: Double? = null) {
    val view = webView ?: return
    val argJs = arg?.toString() ?: "null"
    val script =
      "(function(){try{if(window.__cadenceMediaCommand){window.__cadenceMediaCommand('" +
        command +
        "'," +
        argJs +
        ")}}catch(e){}})();"
    // evaluateJavascript must run on the main thread; commands may arrive from the session
    // callback thread.
    view.post { view.evaluateJavascript(script, null) }
  }
}

/**
 * Cadence's Android bridge: runtime permissions (Scoped Storage / notifications), the in-app
 * music-folder picker, SAF lyrics import, external links, the foreground media playback
 * service and the debug logger. Commands are reached from JS as
 * `invoke("plugin:cadence|<snake_case_name>")`.
 */
@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications"),
    Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "storage"),
  ]
)
class CadenceMobilePlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null

  override fun load(webView: WebView) {
    super.load(webView)
    this.webView = webView
    MediaJsBridge.webView = webView
  }

  /* ------------------------------------------------------------------ storage access */

  private fun storageGranted(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      activity.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) ==
        PackageManager.PERMISSION_GRANTED
    }
  }

  @Command
  fun checkStorageAccess(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", storageGranted())
    res.put("sdkInt", Build.VERSION.SDK_INT)
    invoke.resolve(res)
  }

  /**
   * API 30+: the All-files access settings page (the only way a music player keeps the
   * path-based library scanner working under Scoped Storage). API 29: the classic runtime
   * READ_EXTERNAL_STORAGE dialog through the Tauri permission helper.
   */
  @Command
  fun requestStorageAccess(invoke: Invoke) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val intent = Intent(
        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
        Uri.parse("package:${activity.packageName}")
      )
      try {
        activity.startActivity(intent)
      } catch (_: Exception) {
        // Some OEMs drop the direct deep link; fall back to the app details page where the
        // "All files access" toggle lives.
        val fallback = Intent(
          Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
          Uri.parse("package:${activity.packageName}")
        )
        activity.startActivity(fallback)
      }
      // The user returns via the system back gesture; the renderer re-checks on visibility.
      invoke.resolve(JSObject())
    } else {
      requestPermissionForAlias("storage", invoke, "storagePermissionCallback")
    }
  }

  @PermissionCallback
  fun storagePermissionCallback(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", storageGranted())
    invoke.resolve(res)
  }

  /* ------------------------------------------------------------------ notifications */

  private fun notificationsGranted(): Boolean {
    if (Build.VERSION.SDK_INT < 33) return true
    return activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED
  }

  @Command
  fun checkNotificationPermission(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", notificationsGranted())
    invoke.resolve(res)
  }

  @Command
  fun requestNotificationPermission(invoke: Invoke) {
    if (Build.VERSION.SDK_INT < 33) {
      invoke.resolve(JSObject().apply { put("granted", true) })
      return
    }
    requestPermissionForAlias("notifications", invoke, "notificationPermissionCallback")
  }

  @PermissionCallback
  fun notificationPermissionCallback(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", notificationsGranted())
    invoke.resolve(res)
  }

  /* ------------------------------------------------------------------ pickers */

  /** In-app directory browser that returns an absolute path (all-files access required). */
  @Command
  fun pickDirectory(invoke: Invoke) {
    try {
      val intent = Intent(activity, DirectoryPickerActivity::class.java)
      startActivityForResult(invoke, intent, "directoryPickerResult")
    } catch (ex: Exception) {
      Log.e(TAG, "pickDirectory failed: ${ex.message}")
      invoke.reject(ex.message ?: "Could not open the folder picker")
    }
  }

  @ActivityCallback
  fun directoryPickerResult(invoke: Invoke, result: ActivityResult) {
    when (result.resultCode) {
      Activity.RESULT_OK -> {
        val path = result.data?.getStringExtra("path")
        if (path.isNullOrEmpty()) {
          invoke.reject("No folder selected")
        } else {
          val res = JSObject()
          res.put("path", path)
          invoke.resolve(res)
        }
      }
      Activity.RESULT_CANCELED -> invoke.reject("canceled")
      else -> invoke.reject("Folder picker failed")
    }
  }

  /** SAF document picker for sidecar lyrics; returns the decoded text directly. */
  @Command
  fun pickLyricsFile(invoke: Invoke) {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        putExtra(
          Intent.EXTRA_MIME_TYPES,
          arrayOf(
            "text/*",
            "application/x-subrip",
            "application/xml",
            "application/octet-stream"
          )
        )
      }
      startActivityForResult(invoke, intent, "lyricsFileResult")
    } catch (ex: Exception) {
      Log.e(TAG, "pickLyricsFile failed: ${ex.message}")
      invoke.reject(ex.message ?: "Could not open the document picker")
    }
  }

  @ActivityCallback
  fun lyricsFileResult(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK || result.data?.data == null) {
      invoke.reject("canceled")
      return
    }
    val uri = result.data!!.data!!
    val name = queryDisplayName(uri)?.lowercase() ?: ""
    val ext = name.substringAfterLast('.', "")
    if (ext !in setOf("lrc", "ttml", "qrc", "srt", "txt")) {
      invoke.reject("Unsupported lyrics format: .$ext")
      return
    }
    try {
      // Matches MAX_SIDECAR_TEXT_BYTES on the Rust side (2 MiB).
      val text = activity.contentResolver.openInputStream(uri)?.use { input ->
        val reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
        val builder = StringBuilder()
        var line = reader.readLine()
        while (line != null && builder.length <= 2 * 1024 * 1024) {
          builder.append(line).append('\n')
          line = reader.readLine()
        }
        builder.toString()
      } ?: run {
        invoke.reject("Could not read the lyrics file")
        return
      }
      val res = JSObject()
      res.put("path", uri.toString())
      res.put("text", text)
      invoke.resolve(res)
    } catch (ex: Exception) {
      Log.e(TAG, "lyrics read failed: ${ex.message}")
      invoke.reject(ex.message ?: "Could not read the lyrics file")
    }
  }

  private fun queryDisplayName(uri: Uri): String? {
    activity.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      cursor ->
      if (cursor.moveToFirst()) {
        val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
        if (index >= 0) return cursor.getString(index)
      }
    }
    return null
  }

  /* ------------------------------------------------------------------ external links */

  @Command
  fun openUrl(invoke: Invoke) {
    val args = invoke.parseArgs(OpenUrlArgs::class.java)
    val parsed = try {
      Uri.parse(args.url)
    } catch (_: Exception) {
      null
    }
    if (parsed == null || (parsed.scheme != "http" && parsed.scheme != "https")) {
      invoke.reject("Only http(s) URLs may be opened")
      return
    }
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, parsed))
      invoke.resolve(JSObject())
    } catch (ex: Exception) {
      invoke.reject("No app can open this link")
    }
  }

  /* ------------------------------------------------------------------ media service */

  @Command
  fun mediaUpdate(invoke: Invoke) {
    val args = invoke.parseArgs(MediaUpdateArgs::class.java)
    val state = MediaState(
      active = args.active,
      playing = args.playing,
      title = args.title,
      artist = args.artist,
      album = args.album,
      durationMs = args.durationMs,
      positionMs = args.positionMs,
      artworkPath = args.artworkPath,
      shuffle = args.shuffle,
      repeat = args.repeat,
    )
    CadenceMediaService.submit(activity, state)
    MediaJsBridge.playing = state.active && state.playing
    invoke.resolve(JSObject())
  }

  @Command
  fun mediaStop(invoke: Invoke) {
    CadenceMediaService.shutdownService(activity)
    MediaJsBridge.playing = false
    invoke.resolve(JSObject())
  }

  /* ------------------------------------------------------------------ diagnostics */

  @Command
  fun log(invoke: Invoke) {
    val args = invoke.parseArgs(LogArgs::class.java)
    val message = args.message.take(4000)
    when (args.level) {
      "error" -> Log.e(TAG, message)
      "warn" -> Log.w(TAG, message)
      "debug" -> Log.d(TAG, message)
      else -> Log.i(TAG, message)
    }
    invoke.resolve(JSObject())
  }

  @Command
  fun debugState(invoke: Invoke) {
    val debugBuild = (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    val res = JSObject()
    res.put("sdkInt", Build.VERSION.SDK_INT)
    res.put("storageGranted", storageGranted())
    res.put("notificationsGranted", notificationsGranted())
    res.put("debugBuild", debugBuild)
    res.put("serviceRunning", CadenceMediaService.isRunning())
    res.put("webviewAttached", webView != null)
    invoke.resolve(res)
  }
}
