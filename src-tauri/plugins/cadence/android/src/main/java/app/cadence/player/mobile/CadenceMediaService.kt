package app.cadence.player.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat as MediaNotificationCompat
import java.util.concurrent.Executors

private const val TAG = "Cadence"

/** Immutable snapshot of playback state pushed from the renderer on every relevant change. */
data class MediaState(
  val active: Boolean,
  val playing: Boolean,
  val title: String,
  val artist: String,
  val album: String,
  val durationMs: Long,
  val positionMs: Long,
  val artworkPath: String?,
  val shuffle: Boolean,
  val repeat: String,
)

/**
 * Foreground service (`mediaPlayback`) that keeps the WebView process alive while audio plays
 * and exposes Play/Pause/Next/Previous/Seek on the notification shade, lock screen and hardware
 * media keys through a platform [MediaSession]. Transport events are forwarded to the renderer
 * via [MediaJsBridge]; the renderer remains the single source of truth for playback state.
 */
class CadenceMediaService : Service() {
  private lateinit var notificationManager: NotificationManager
  private var mediaSession: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private val artworkExecutor = Executors.newSingleThreadExecutor()
  @Volatile
  private var renderedArtworkPath: String? = null
  @Volatile
  private var lastArtwork: Bitmap? = null
  @Volatile
  private var renderedNotifKey: String? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    running = true
    notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    createChannel()

    val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
    wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Cadence:playback").apply {
      setReferenceCounted(false)
    }

    val session = MediaSession(this, "CadencePlayback")
    session.setFlags(
      MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS
    )
    session.setCallback(object : MediaSession.Callback() {
      override fun onPlay() = dispatchToJs("play")

      override fun onPause() = dispatchToJs("pause")

      override fun onSkipToNext() = dispatchToJs("next")

      override fun onSkipToPrevious() = dispatchToJs("previous")

      override fun onStop() = dispatchToJs("pause")

      override fun onSeekTo(pos: Long) = dispatchToJs("seek", pos / 1000.0)
    })
    session.setActive(true)
    mediaSession = session
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Notification action buttons arrive as re-delivered start commands.
    when (intent?.action) {
      ACTION_PLAY -> dispatchToJs("play")
      ACTION_PAUSE -> dispatchToJs("pause")
      ACTION_NEXT -> dispatchToJs("next")
      ACTION_PREVIOUS -> dispatchToJs("previous")
    }

    // Must reach startForeground() within the system grace period after startForegroundService().
    val initial = buildNotification(latest, artwork = lastArtwork)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, initial, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
    } else {
      @Suppress("DEPRECATION")
      startForeground(NOTIFICATION_ID, initial)
    }
    render()
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    running = false
    instance = null
    mediaSession?.setActive(false)
    mediaSession?.release()
    mediaSession = null
    wakeLock?.takeIf { it.isHeld }?.release()
    wakeLock = null
    artworkExecutor.shutdownNow()
    super.onDestroy()
  }

  /** Applies [latest] to the session, notification and wakelock. Runs on the main thread. */
  private fun render() {
    val state = latest
    if (state == null) {
      shutdownService(this)
      return
    }
    val session = mediaSession ?: return

    // CPU must stay awake while playing so WebView timers keep advancing the queue.
    if (state.playing) {
      wakeLock?.takeIf { !it.isHeld }?.acquire()
    } else {
      wakeLock?.takeIf { it.isHeld }?.release()
    }

    val position = state.positionMs.coerceAtLeast(0L)
    val actions =
      PlaybackState.ACTION_PLAY or
        PlaybackState.ACTION_PAUSE or
        PlaybackState.ACTION_PLAY_PAUSE or
        PlaybackState.ACTION_SKIP_TO_NEXT or
        PlaybackState.ACTION_SKIP_TO_PREVIOUS or
        PlaybackState.ACTION_SEEK_TO or
        PlaybackState.ACTION_STOP
    val stateCode = when {
      state.playing -> PlaybackState.STATE_PLAYING
      state.active -> PlaybackState.STATE_PAUSED
      else -> PlaybackState.STATE_STOPPED
    }
    session.setPlaybackState(
      PlaybackState.Builder()
        .setState(stateCode, position, if (state.playing) 1f else 0f)
        .setActions(actions)
        .build()
    )

    session.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, state.title.ifEmpty { "Cadence" })
        .putString(MediaMetadata.METADATA_KEY_ARTIST, state.artist)
        .putString(MediaMetadata.METADATA_KEY_ALBUM, state.album)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, state.durationMs)
        .build()
    )

    session.setShuffleMode(
      if (state.shuffle) MediaSession.SHUFFLE_MODE_ALL else MediaSession.SHUFFLE_MODE_NONE
    )
    session.setRepeatMode(
      when (state.repeat) {
        "one" -> MediaSession.REPEAT_MODE_ONE
        "all" -> MediaSession.REPEAT_MODE_ALL
        else -> MediaSession.REPEAT_MODE_NONE
      }
    )

    // Only rebuild the notification when a visible field changes (the session playback state
    // above is refreshed on every position tick instead).
    val notifKey =
      "${state.title}|${state.artist}|${state.album}|${state.playing}|${state.artworkPath}"
    if (notifKey == renderedNotifKey) return
    renderedNotifKey = notifKey

    val artworkPath = state.artworkPath
    if (artworkPath.isNullOrEmpty()) {
      renderedArtworkPath = null
      lastArtwork = null
      notifyUpdate(state, artwork = null)
    } else if (artworkPath == renderedArtworkPath) {
      // Same art as the last decode (or that decode failed); reuse whatever we have.
      notifyUpdate(state, artwork = lastArtwork)
    } else {
      // Album art decodes off the main thread; push a notification update when it lands.
      renderedArtworkPath = artworkPath
      artworkExecutor.execute {
        val bitmap = decodeArtwork(artworkPath)
        Handler(Looper.getMainLooper()).post {
          if (instance === this && latest === state) {
            lastArtwork = bitmap
            notifyUpdate(state, artwork = bitmap)
          }
        }
      }
    }
  }

  private fun notifyUpdate(state: MediaState, artwork: Bitmap?) {
    lastArtwork = artwork
    try {
      notificationManager.notify(NOTIFICATION_ID, buildNotification(state, artwork))
    } catch (ex: Exception) {
      Log.e(TAG, "Notification update failed: ${ex.message}")
    }
  }

  private fun buildNotification(state: MediaState?, artwork: Bitmap?): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
      ?: Intent().setClassName(packageName, "app.cadence.player.MainActivity")
    val contentIntent = PendingIntent.getActivity(
      this,
      0,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val playPause = if (state?.playing == true) {
      serviceAction(ACTION_PAUSE, REQUEST_PAUSE, "Pause")
    } else {
      serviceAction(ACTION_PLAY, REQUEST_PLAY, "Play")
    }
    val previous = serviceAction(ACTION_PREVIOUS, REQUEST_PREVIOUS, "Previous")
    val next = serviceAction(ACTION_NEXT, REQUEST_NEXT, "Next")

    val artistAlbum = listOfNotNull(
      state?.artist?.takeIf { it.isNotEmpty() },
      state?.album?.takeIf { it.isNotEmpty() }
    ).joinToString(" · ")

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(smallIconResId())
      .setContentTitle(state?.title?.ifEmpty { "Cadence" } ?: "Cadence")
      .setContentText(artistAlbum.ifEmpty { "Nothing playing" })
      .setLargeIcon(artwork)
      .setContentIntent(contentIntent)
      .setOngoing(state?.playing == true)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .addAction(previous)
      .addAction(playPause)
      .addAction(next)
      .setStyle(
        MediaNotificationCompat.MediaStyle()
          .setShowActionsInCompactView(0, 1, 2)
      )
      .build()
  }

  private fun serviceAction(action: String, requestCode: Int, label: String): NotificationCompat.Action {
    val intent = Intent(this, CadenceMediaService::class.java).setAction(action)
    val pending = PendingIntent.getService(
      this,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    return NotificationCompat.Action.Builder(0, label, pending).build()
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Playback",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Cadence playback controls"
        setSound(null, null)
        enableVibration(false)
        setShowBadge(false)
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        )
      }
      notificationManager.createNotificationChannel(channel)
    }
  }

  private fun smallIconResId(): Int {
    val id = resources.getIdentifier("ic_launcher", "mipmap", packageName)
    return if (id != 0) id else android.R.drawable.ic_media_play
  }

  private fun decodeArtwork(path: String): Bitmap? {
    return try {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(path, bounds)
      val maxDim = 512
      var sample = 1
      while (bounds.outWidth / sample > maxDim * 2 || bounds.outHeight / sample > maxDim * 2) {
        sample *= 2
      }
      val options = BitmapFactory.Options().apply { inSampleSize = sample }
      BitmapFactory.decodeFile(path, options)
    } catch (ex: Exception) {
      Log.w(TAG, "Artwork decode failed: ${ex.message}")
      null
    }
  }

  companion object {
    private const val CHANNEL_ID = "cadence_playback"
    private const val NOTIFICATION_ID = 0x0CAD
    private const val ACTION_PLAY = "cadence.action.PLAY"
    private const val ACTION_PAUSE = "cadence.action.PAUSE"
    private const val ACTION_NEXT = "cadence.action.NEXT"
    private const val ACTION_PREVIOUS = "cadence.action.PREVIOUS"
    private const val REQUEST_PLAY = 1
    private const val REQUEST_PAUSE = 2
    private const val REQUEST_NEXT = 3
    private const val REQUEST_PREVIOUS = 4

    @Volatile
    private var latest: MediaState? = null

    @Volatile
    private var instance: CadenceMediaService? = null

    @Volatile
    private var running: Boolean = false

    fun isRunning(): Boolean = running

    /** Push a new state: starts the service when playback becomes active, else tears it down. */
    fun submit(context: Context, state: MediaState) {
      latest = state
      if (state.active) {
        if (!running) {
          try {
            context.startForegroundService(Intent(context, CadenceMediaService::class.java))
          } catch (ex: Exception) {
            Log.e(TAG, "Could not start media service: ${ex.message}")
          }
        } else {
          instance?.render()
        }
      } else {
        shutdownService(context)
      }
    }

    fun shutdownService(context: Context) {
      latest = null
      if (running) {
        try {
          context.stopService(Intent(context, CadenceMediaService::class.java))
        } catch (ex: Exception) {
          Log.e(TAG, "Could not stop media service: ${ex.message}")
        }
      }
    }

    private fun dispatchToJs(command: String, arg: Double? = null) {
      MediaJsBridge.dispatch(command, arg)
    }
  }
}
