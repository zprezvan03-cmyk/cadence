package app.cadence.player.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Log
import android.util.Size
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
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.security.MessageDigest
import java.util.concurrent.Executors
import org.json.JSONArray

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

@InvokeArg
class ScanMediaStoreArgs {
  var safTrees: Array<String> = arrayOf()
  var artworkDir: String = ""
}

@InvokeArg
class SaveAlbumThumbArgs {
  var album: String = ""
  var artist: String = ""
  var width: Int = 160
  var destDir: String = ""
}

@InvokeArg
class OpenMediaFdArgs {
  lateinit var uri: String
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
    Permission(strings = [Manifest.permission.READ_MEDIA_AUDIO], alias = "media-audio"),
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

  /** Runtime permission that unlocks MediaStore reads (D-032): READ_MEDIA_AUDIO on API 33+,
   *  READ_EXTERNAL_STORAGE on API ≤ 32 (manifest maxSdkVersion=32). */
  private fun mediaReadPermission(): String =
    if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO
    else Manifest.permission.READ_EXTERNAL_STORAGE

  private fun storageGranted(): Boolean =
    activity.checkSelfPermission(mediaReadPermission()) == PackageManager.PERMISSION_GRANTED

  /** All-files access — only needed by the legacy path-based folder browser, not by the
   *  MediaStore scanner or `content://` playback. Reported separately for diagnostics. */
  private fun manageGranted(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && Environment.isExternalStorageManager()

  @Command
  fun checkStorageAccess(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", storageGranted())
    res.put("manageGranted", manageGranted())
    res.put("canRequest", !storageGranted())
    res.put("sdkInt", Build.VERSION.SDK_INT)
    res.put("mode", if (Build.VERSION.SDK_INT >= 33) "media" else "legacy")
    invoke.resolve(res)
  }

  /** Requests the runtime media-read permission through the Tauri permission helper; the
   *  dialog result arrives in [storagePermissionCallback] which resolves the same invoke. */
  @Command
  fun requestStorageAccess(invoke: Invoke) {
    if (storageGranted()) {
      val res = JSObject()
      res.put("granted", true)
      invoke.resolve(res)
      return
    }
    val alias = if (Build.VERSION.SDK_INT >= 33) "media-audio" else "storage"
    requestPermissionForAlias(alias, invoke, "storagePermissionCallback")
  }

  @PermissionCallback
  fun storagePermissionCallback(invoke: Invoke) {
    val res = JSObject()
    res.put("granted", storageGranted())
    res.put("manageGranted", manageGranted())
    invoke.resolve(res)
  }

  /* ------------------------------------------------------------------ MediaStore scan (D-033) */

  private val playableAudioExtensions =
    setOf("flac", "mp3", "m4a", "mp4", "aac", "wav", "ogg", "oga", "opus", "webm", "aif", "aiff")

  /** Hard cap so a huge SAF tree can never stall the scan (D-037). */
  private val maxSafDocuments = 5000
  private val maxSafDepth = 8

  /** Plugin commands execute on the WebView's main thread; the scan (per-file ALAC sniff
   *  reads, retriever probes, SAF walks) and album-thumb work (loadThumbnail + JPEG encode)
   *  block it past the 5 s ANR watchdog when run inline. Single-thread executors move the
   *  I/O off the main thread and serialize overlapping requests instead of stacking them.
   *  `invoke.resolve`/`reject` are safe from any thread (JNI → pending-call map → eval
   *  posted to the event loop). */
  private val scanExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "cadence-scan") }
  private val thumbExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "cadence-thumb") }

  /**
   * One batched library scan: a single `MediaStore.Audio` query (IS_MUSIC ≠ 0, duration > 5 s)
   * plus an optional DocumentsContract walk of persisted SAF trees. Every row carries its
   * metadata inline so the renderer never issues per-file IPC (`preParsed` in WalkedAudioFile).
   */
  @Command
  fun scanMediaStore(invoke: Invoke) {
    val args = invoke.parseArgs(ScanMediaStoreArgs::class.java)
    // Run the whole body off the main thread: it does per-file I/O (ALAC sniff reads up to
    // ~390 KB per m4a, MediaMetadataRetriever probes, SAF walks) plus org.json serialization
    // of every row — inline it trips the 5 s ANR watchdog on real libraries.
    scanExecutor.execute { runScanMediaStore(args, invoke) }
  }

  private fun runScanMediaStore(args: ScanMediaStoreArgs, invoke: Invoke) {
    if (!storageGranted()) {
      val res = JSObject()
      res.put("granted", false)
      res.put("count", 0)
      res.put("mediaStoreCount", 0)
      res.put("queryMs", 0)
      res.put("totalMs", 0)
      res.put("files", JSONArray())
      val errs = JSONArray()
      errs.put(JSObject().apply {
        put("path", "mediastore")
        put("reason", "Media read permission is not granted")
      })
      res.put("errors", errs)
      invoke.resolve(res)
      return
    }
    try {
      val startedAt = SystemClock.elapsedRealtime()
      val files = JSONArray()
      val errors = JSONArray()
      val mediaIndex = HashMap<String, Boolean>() // "displayname|size" → seen (SAF dedupe)
      var mediaStoreCount = 0

      val projection = arrayOf(
        MediaStore.Audio.Media._ID,
        MediaStore.Audio.Media.TITLE,
        MediaStore.Audio.Media.ARTIST,
        MediaStore.Audio.Media.ALBUM,
        MediaStore.Audio.Media.ALBUM_ID,
        MediaStore.Audio.Media.DURATION,
        MediaStore.Audio.Media.SIZE,
        MediaStore.Audio.Media.DATE_MODIFIED,
        MediaStore.Audio.Media.MIME_TYPE,
        MediaStore.Audio.Media.TRACK,
        MediaStore.Audio.Media.YEAR,
        MediaStore.Audio.Media.DISPLAY_NAME,
      )
      val selection = "${MediaStore.Audio.Media.IS_MUSIC}!=0 AND ${MediaStore.Audio.Media.DURATION}>5000"
      val queryStarted = SystemClock.elapsedRealtime()
      activity.contentResolver.query(
        MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
        projection,
        selection,
        null,
        null
      )?.use { cursor ->
        val colId = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
        val colTitle = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
        val colArtist = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
        val colAlbum = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM)
        val colDuration = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
        val colSize = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
        val colModified = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)
        val colMime = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.MIME_TYPE)
        val colTrack = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.TRACK)
        val colYear = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.YEAR)
        val colName = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)
        while (cursor.moveToNext()) {
          val id = cursor.getLong(colId)
          val size = cursor.getLong(colSize)
          val displayName = cursor.getString(colName) ?: ""
          val mime = cursor.getString(colMime) ?: ""
          val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
          val row = JSObject()
          row.put("path", uri.toString())
          row.put("size", size)
          row.put("mtimeMs", cursor.getLong(colModified) * 1000L)
          row.put("title", cursor.getString(colTitle)?.takeIf { it.isNotBlank() } ?: displayName.substringBeforeLast('.'))
          row.put("artist", cursor.getString(colArtist)?.takeIf { it.isNotBlank() } ?: "Unknown Artist")
          row.put("album", cursor.getString(colAlbum)?.takeIf { it.isNotBlank() } ?: "Unknown Album")
          row.put("durationMs", cursor.getLong(colDuration))
          row.put("mime", mime)
          val ext = displayName.substringAfterLast('.', "").lowercase()
          var codec = codecForMime(mime, ext)
          if (mime == "audio/mp4" || mime == "audio/x-m4a" || ext == "m4a" || ext == "mp4") {
            codec = if (sniffAlac(uri, size)) "ALAC" else "aac"
          }
          row.put("codec", codec)
          row.put("container", containerForMime(mime, ext))
          val trackRaw = cursor.getString(colTrack)
          val trackNo = trackRaw?.substringBefore('/')?.trim()?.toIntOrNull()
          row.put("trackNo", trackNo ?: jsonNull())
          row.put("year", if (cursor.isNull(colYear)) jsonNull() else cursor.getInt(colYear))
          files.put(row)
          mediaStoreCount += 1
          if (displayName.isNotEmpty()) mediaIndex["${displayName.lowercase()}|$size"] = true
        }
      }
      val queryMs = SystemClock.elapsedRealtime() - queryStarted

      // Persisted SAF trees (manual specific folders, D-037): merge documents MediaStore
      // does not index; matched name+size rows reuse the MediaStore row above (skipped here).
      val persistedTrees = activity.contentResolver.persistedUriPermissions
        .filter { it.isReadPermission }
        .map { it.uri.toString() }
        .toHashSet()
      val seenDocuments = HashSet<String>()
      for (tree in args.safTrees) {
        if (tree !in persistedTrees) {
          val err = JSObject()
          err.put("path", tree)
          err.put("reason", "SAF read permission no longer persisted — re-pick the folder")
          errors.put(err)
          continue
        }
        try {
          walkSafTree(Uri.parse(tree), seenDocuments, mediaIndex, args.artworkDir) { doc ->
            files.put(doc)
          }
        } catch (ex: Exception) {
          val err = JSObject()
          err.put("path", tree)
          err.put("reason", "SAF walk failed: ${ex.message}")
          errors.put(err)
        }
      }

      val res = JSObject()
      res.put("granted", true)
      res.put("files", files)
      res.put("errors", errors)
      res.put("count", files.length())
      res.put("mediaStoreCount", mediaStoreCount)
      res.put("queryMs", queryMs)
      res.put("totalMs", SystemClock.elapsedRealtime() - startedAt)
      invoke.resolve(res)
    } catch (ex: SecurityException) {
      val res = JSObject()
      res.put("granted", false)
      res.put("count", 0)
      res.put("mediaStoreCount", 0)
      res.put("queryMs", 0)
      res.put("totalMs", 0)
      res.put("files", JSONArray())
      val errs = JSONArray()
      errs.put(JSObject().apply {
        put("path", "mediastore")
        put("reason", "Permission denied: ${ex.message}")
      })
      res.put("errors", errs)
      invoke.resolve(res)
    } catch (ex: Exception) {
      Log.e(TAG, "scanMediaStore failed: ${ex.message}")
      invoke.reject(ex.message ?: "MediaStore scan failed")
    }
  }

  private fun codecForMime(mime: String, ext: String): String = when {
    mime == "audio/flac" || ext == "flac" -> "flac"
    mime == "audio/mpeg" || ext == "mp3" -> "mp3"
    mime == "audio/mp4" || mime == "audio/x-m4a" || mime == "audio/aac" || ext == "m4a" || ext == "aac" -> "aac"
    mime.startsWith("audio/wav") || ext == "wav" -> "wav"
    mime == "audio/opus" || ext == "opus" -> "opus"
    mime == "audio/ogg" || ext == "ogg" || ext == "oga" -> "ogg"
    mime == "video/webm" || ext == "webm" -> "webm"
    ext.isNotEmpty() -> ext
    else -> "unknown"
  }

  private fun containerForMime(mime: String, ext: String): String = when {
    mime == "audio/flac" || ext == "flac" -> "FLAC"
    mime == "audio/mpeg" || ext == "mp3" -> "MPEG"
    mime == "audio/mp4" || ext == "m4a" || ext == "mp4" -> "MP4"
    mime == "audio/aac" || ext == "aac" -> "AAC"
    mime.startsWith("audio/wav") || ext == "wav" -> "WAV"
    mime == "audio/opus" || ext == "opus" -> "OPUS"
    mime == "audio/ogg" || ext == "ogg" || ext == "oga" -> "OGG"
    mime == "video/webm" || ext == "webm" -> "WEBM"
    ext.isNotEmpty() -> ext.uppercase()
    else -> "AUDIO"
  }

  private fun jsonNull(): Any = org.json.JSONObject.NULL

  /** True when the MP4 contains an `alac` fourcc (moov head or file tail — moov may sit at the end). */
  private fun sniffAlac(uri: Uri, size: Long): Boolean {
    if (size <= 0) return false
    return try {
      val pfd = activity.contentResolver.openFileDescriptor(uri, "r") ?: return false
      ParcelFileDescriptor.AutoCloseInputStream(pfd).use { input ->
        val headLen = minOf(size, 262_144L).toInt()
        val head = ByteArray(headLen)
        var read = 0
        while (read < headLen) {
          val n = input.read(head, read, headLen - read)
          if (n < 0) break
          read += n
        }
        var found = containsFourCc(head, read, "alac")
        if (!found && size > headLen) {
          val tailLen = minOf(size - headLen, 131_072L).toInt()
          val skip = size - headLen - tailLen
          var skipped = 0L
          while (skipped < skip) {
            val s = input.skip(skip - skipped)
            if (s <= 0) break
            skipped += s
          }
          val tail = ByteArray(tailLen)
          var tRead = 0
          while (tRead < tailLen) {
            val n = input.read(tail, tRead, tailLen - tRead)
            if (n < 0) break
            tRead += n
          }
          found = containsFourCc(tail, tRead, "alac")
        }
        found
      }
    } catch (ex: Exception) {
      false
    }
  }

  private fun containsFourCc(buffer: ByteArray, length: Int, tag: String): Boolean {
    val needle = tag.toByteArray(Charsets.US_ASCII)
    if (length < needle.size) return false
    outer@ for (i in 0..(length - needle.size)) {
      for (j in needle.indices) {
        if (buffer[i + j] != needle[j]) continue@outer
      }
      return true
    }
    return false
  }

  /** BFS walk of a persisted SAF tree; matches MediaStore rows by name+size, probes the rest. */
  private fun walkSafTree(
    root: Uri,
    seenDocuments: MutableSet<String>,
    mediaIndex: Map<String, Boolean>,
    artworkDir: String,
    emit: (JSObject) -> Unit,
  ) {
    val treeDocId = DocumentsContract.getTreeDocumentId(root)
    val queue = ArrayDeque<Pair<String, Int>>()
    queue.add(treeDocId to 0)
    var emitted = 0
    while (queue.isNotEmpty() && emitted < maxSafDocuments) {
      val (docId, depth) = queue.removeFirst()
      val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(root, docId)
      val cursor = activity.contentResolver.query(
        childrenUri,
        arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_SIZE,
          DocumentsContract.Document.COLUMN_MIME_TYPE,
          DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        ),
        null,
        null,
        null
      ) ?: continue
      cursor.use {
        val cDoc = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
        val cName = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
        val cSize = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_SIZE)
        val cMime = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
        val cMod = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
        while (cursor.moveToNext()) {
          val childDocId = cursor.getString(cDoc)
          if (!seenDocuments.add(childDocId)) continue
          val mime = cursor.getString(cMime) ?: ""
          val isDir = mime == DocumentsContract.Document.MIME_TYPE_DIR
          if (isDir) {
            if (depth + 1 <= maxSafDepth) queue.add(childDocId to (depth + 1))
            continue
          }
          val name = cursor.getString(cName) ?: continue
          val ext = name.substringAfterLast('.', "").lowercase()
          if (!mime.startsWith("audio/") && ext !in playableAudioExtensions) continue
          val size = if (cursor.isNull(cSize)) 0L else cursor.getLong(cSize)
          if (mediaIndex.containsKey("${name.lowercase()}|$size")) continue // already indexed
          val docUri = DocumentsContract.buildDocumentUriUsingTree(root, childDocId)
          val probed = probeDocument(docUri, name, size, mime, artworkDir) ?: continue
          val row = JSObject()
          row.put("path", docUri.toString())
          row.put("size", size)
          row.put("mtimeMs", if (cursor.isNull(cMod)) 0L else cursor.getLong(cMod))
          row.put("title", probed.title)
          row.put("artist", probed.artist)
          row.put("album", probed.album)
          row.put("durationMs", probed.durationMs)
          row.put("mime", mime)
          row.put("codec", probed.codec)
          row.put("container", probed.container)
          row.put("trackNo", probed.trackNo ?: jsonNull())
          row.put("year", probed.year ?: jsonNull())
          if (probed.artworkFile != null) row.put("artworkFile", probed.artworkFile)
          emit(row)
          emitted += 1
          if (emitted >= maxSafDocuments) break
        }
      }
    }
  }

  private data class ProbedDocument(
    val title: String,
    val artist: String,
    val album: String,
    val durationMs: Long,
    val trackNo: Int?,
    val year: Int?,
    val artworkFile: String?,
    val codec: String,
    val container: String,
  )

  /** Duration/artist/album/title (+ embedded cover) for documents MediaStore does not know. */
  private fun probeDocument(
    uri: Uri,
    displayName: String,
    size: Long,
    mime: String,
    artworkDir: String,
  ): ProbedDocument? {
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(activity, uri)
      val duration = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
        ?.toLongOrNull() ?: 0L
      if (duration <= 5_000L) return null
      val fallbackTitle = displayName.substringBeforeLast('.')
      val title = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)
        ?.takeIf { it.isNotBlank() } ?: fallbackTitle
      val artist = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)
        ?.takeIf { it.isNotBlank() } ?: "Unknown Artist"
      val album = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM)
        ?.takeIf { it.isNotBlank() } ?: "Unknown Album"
      val trackNo = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER)
        ?.substringBefore('/')?.trim()?.toIntOrNull()
      val year = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR)
        ?.toIntOrNull()
      var artworkFile: String? = null
      val picture = retriever.embeddedPicture
      if (picture != null && artworkDir.isNotEmpty()) {
        artworkFile = saveArtworkBytes(picture, artworkDir)
      }
      val ext = displayName.substringAfterLast('.', "").lowercase()
      val codec = if (mime == "audio/mp4" || ext == "m4a" || ext == "mp4") {
        if (sniffAlac(uri, size)) "ALAC" else "aac"
      } else {
        codecForMime(mime, ext)
      }
      return ProbedDocument(
        title = title,
        artist = artist,
        album = album,
        durationMs = duration,
        trackNo = trackNo,
        year = year,
        artworkFile = artworkFile,
        codec = codec,
        container = containerForMime(mime, ext),
      )
    } catch (ex: Exception) {
      return null
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {
      }
    }
  }

  /** Saves bytes into the artwork cache under a content hash (mirrors Rust `cmd_save_artwork`). */
  private fun saveArtworkBytes(bytes: ByteArray, destDir: String): String? = try {
    val digest = MessageDigest.getInstance("SHA-1")
    val hash = digest.digest(bytes).joinToString("") { "%02x".format(it) }.take(40)
    val dir = File(destDir)
    if (!dir.isDirectory && !dir.mkdirs()) null
    else {
      val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
      val scaled = scaleDown(bmp, 1024)
      val target = File(dir, "$hash.jpg")
      if (!target.exists()) {
        FileOutputStream(target).use { out ->
          scaled.compress(Bitmap.CompressFormat.JPEG, 85, out)
        }
      }
      if (scaled !== bmp) bmp.recycle()
      scaled.recycle()
      target.name
    }
  } catch (ex: Exception) {
    null
  }

  private fun scaleDown(bitmap: Bitmap, maxDimension: Int): Bitmap {
    val largest = maxOf(bitmap.width, bitmap.height)
    if (largest <= maxDimension) return bitmap
    val factor = maxDimension.toFloat() / largest
    val scaled = Bitmap.createScaledBitmap(
      bitmap,
      (bitmap.width * factor).toInt().coerceAtLeast(1),
      (bitmap.height * factor).toInt().coerceAtLeast(1),
      true,
    )
    return scaled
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

  /* ------------------------------------------------------------------ content:// sources (D-034) */

  /**
   * Hands a raw `content://` file descriptor to Rust (`File::from_raw_fd`); ownership passes
   * to the caller which must close it. Used for MediaStore/SAF playback and ALAC decoding —
   * `File::open("content://…")` can never work.
   */
  @Command
  fun openMediaFd(invoke: Invoke) {
    val args = invoke.parseArgs(OpenMediaFdArgs::class.java)
    try {
      val parsed = Uri.parse(args.uri)
      val scheme = parsed?.scheme
      if (parsed == null || (scheme != "content" && scheme != "document")) {
        invoke.reject("Not a content URI: ${args.uri}")
        return
      }
      val pfd = activity.contentResolver.openFileDescriptor(parsed, "r")
      if (pfd == null) {
        invoke.reject("ContentResolver returned no file descriptor")
        return
      }
      val res = JSObject()
      res.put("fd", pfd.detachFd())
      // Authoritative MIME for the protocol's Content-Type (getType works for MediaStore
      // and SAF providers alike); the renderer only uses its codec as a fallback.
      val mime = try {
        activity.contentResolver.getType(parsed)
      } catch (_: Exception) {
        null
      }
      if (!mime.isNullOrEmpty()) res.put("mime", mime)
      invoke.resolve(res)
    } catch (ex: Exception) {
      Log.e(TAG, "openMediaFd failed: ${ex.message}")
      invoke.reject(ex.message ?: "Could not open the media file")
    }
  }

  /**
   * Album thumbnail for the lazy artwork pipeline (D-035): `loadThumbnail` on API 29+ with
   * album-art / embedded-picture fallbacks, saved as JPEG under the artwork cache. Always
   * resolves — a null `fileName` means the list shows its placeholder.
   */
  @Command
  fun saveAlbumThumb(invoke: Invoke) {
    val args = invoke.parseArgs(SaveAlbumThumbArgs::class.java)
    // loadThumbnail IPC + JPEG encode ≈ 100–500 ms per album; inline it stacks main-thread
    // stalls while the list renders (same ANR class as the scan).
    thumbExecutor.execute {
      val res = JSObject()
      try {
        val fileName = resolveAlbumThumb(args)
        if (fileName != null) res.put("fileName", fileName)
      } catch (ex: Exception) {
        Log.e(TAG, "saveAlbumThumb failed: ${ex.message}")
      }
      invoke.resolve(res)
    }
  }

  private fun resolveAlbumThumb(args: SaveAlbumThumbArgs): String? {
    if (args.destDir.isEmpty() || args.album.isEmpty() || !storageGranted()) return null
    val width = args.width.coerceIn(64, 2048)

    var albumId: Long? = null
    activity.contentResolver.query(
      MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
      arrayOf(MediaStore.Audio.Media.ALBUM_ID),
      "${MediaStore.Audio.Media.ALBUM}=? AND ${MediaStore.Audio.Media.ARTIST}=? AND ${MediaStore.Audio.Media.IS_MUSIC}!=0",
      arrayOf(args.album, args.artist),
      "1"
    )?.use { cursor ->
      if (cursor.moveToFirst()) albumId = cursor.getLong(0)
    }
    val id = albumId ?: return null

    val dest = File(args.destDir, "ms-$id-$width.jpg")
    if (dest.isFile && dest.length() > 0) return dest.name

    var bitmap: Bitmap? = null
    if (Build.VERSION.SDK_INT >= 29) {
      val albumUri = ContentUris.withAppendedId(MediaStore.Audio.Albums.EXTERNAL_CONTENT_URI, id)
      try {
        bitmap = activity.contentResolver.loadThumbnail(albumUri, Size(width, width), null)
      } catch (ex: Exception) {
        Log.d(TAG, "loadThumbnail unavailable: ${ex.message}")
      }
    }
    if (bitmap == null) {
      // Pre-Q albums expose a scaled JPEG through the (deprecated) ALBUM_ART column.
      try {
        activity.contentResolver.query(
          MediaStore.Audio.Albums.EXTERNAL_CONTENT_URI,
          arrayOf(MediaStore.Audio.Albums.ALBUM_ART),
          "${MediaStore.Audio.Albums._ID}=?",
          arrayOf(id.toString()),
          null
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val index = cursor.getColumnIndex(MediaStore.Audio.Albums.ALBUM_ART)
            val path = if (index >= 0) cursor.getString(index) else null
            if (!path.isNullOrEmpty()) bitmap = BitmapFactory.decodeFile(path)
          }
        }
      } catch (_: Exception) {
      }
    }
    if (bitmap == null) {
      // Last resort: embedded picture on any track of the album.
      try {
        activity.contentResolver.query(
          MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
          arrayOf(MediaStore.Audio.Media._ID),
          "${MediaStore.Audio.Media.ALBUM_ID}=?",
          arrayOf(id.toString()),
          "1"
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val trackUri = ContentUris.withAppendedId(
              MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
              cursor.getLong(0)
            )
            val retriever = MediaMetadataRetriever()
            try {
              retriever.setDataSource(activity, trackUri)
              val picture = retriever.embeddedPicture
              if (picture != null) {
                bitmap = BitmapFactory.decodeByteArray(picture, 0, picture.size)
              }
            } finally {
              try {
                retriever.release()
              } catch (_: Exception) {
              }
            }
          }
        }
      } catch (_: Exception) {
      }
    }

    val source = bitmap ?: return null
    val scaled = scaleDown(source, width)
    try {
      val parent = dest.parentFile
      if (parent != null && !parent.isDirectory) parent.mkdirs()
      FileOutputStream(dest).use { out ->
        scaled.compress(Bitmap.CompressFormat.JPEG, 85, out)
      }
    } catch (ex: Exception) {
      return null
    } finally {
      if (scaled !== source) source.recycle()
      scaled.recycle()
    }
    return dest.name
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

  /**
   * SAF tree picker (D-037): ACTION_OPEN_DOCUMENT_TREE with a persistable read grant, kept
   * as the manual "specific folder" option next to the automatic MediaStore scan.
   */
  @Command
  fun pickSafTree(invoke: Invoke) {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
        addFlags(
          Intent.FLAG_GRANT_READ_URI_PERMISSION or
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        )
      }
      startActivityForResult(invoke, intent, "safTreeResult")
    } catch (ex: Exception) {
      Log.e(TAG, "pickSafTree failed: ${ex.message}")
      invoke.reject(ex.message ?: "Could not open the folder picker")
    }
  }

  @ActivityCallback
  fun safTreeResult(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK || result.data?.data == null) {
      invoke.reject("canceled")
      return
    }
    val uri = result.data!!.data!!
    try {
      activity.contentResolver.takePersistableUriPermission(
        uri,
        Intent.FLAG_GRANT_READ_URI_PERMISSION
      )
    } catch (ex: Exception) {
      // Some providers grant read without persistable flags; the scan reports a missing
      // persist permission as a per-tree error instead of failing the whole scan.
      Log.w(TAG, "takePersistableUriPermission failed: ${ex.message}")
    }
    val res = JSObject()
    res.put("uri", uri.toString())
    invoke.resolve(res)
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
