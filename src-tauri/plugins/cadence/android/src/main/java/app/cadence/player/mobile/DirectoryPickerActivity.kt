package app.cadence.player.mobile

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import java.io.File

/**
 * Minimal in-app folder browser. Returns the selected absolute path via
 * `Intent.putExtra("path", ...)`, which the plugin resolves back into the `pick_directory`
 * command. Works only with all-files access (API 30+) or a granted storage permission
 * (API 29) — the renderer requests access before opening this picker.
 */
class DirectoryPickerActivity : Activity() {
  private lateinit var listView: ListView
  private lateinit var pathView: TextView
  private lateinit var upButton: Button
  private val history = ArrayDeque<File>()
  private var current: File = Environment.getExternalStorageDirectory()
  private var entries: List<File> = emptyList()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setTitle("Folder musik")

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(32, 24, 32, 24)
    }

    val title = TextView(this).apply {
      text = "Pilih folder berisi file musik"
      textSize = 16f
      gravity = Gravity.START
    }
    pathView = TextView(this).apply {
      textSize = 13f
      gravity = Gravity.START
      setPadding(0, 8, 0, 16)
    }
    listView = ListView(this)
    val buttons = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.END
      setPadding(0, 16, 0, 0)
    }
    upButton = Button(this).apply {
      text = "Naik"
      setOnClickListener { goUp() }
    }
    val selectButton = Button(this).apply {
      text = "Pilih folder ini"
      setOnClickListener {
        setResult(
          RESULT_OK,
          Intent().putExtra("path", current.absolutePath)
        )
        finish()
      }
    }
    buttons.addView(upButton)
    buttons.addView(selectButton)

    root.addView(title)
    root.addView(pathView)
    root.addView(listView, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
    ))
    root.addView(buttons)
    setContentView(root)

    listView.setOnItemClickListener { _, _, position, _ ->
      val picked = entries.getOrNull(position) ?: return@setOnItemClickListener
      navigate(picked, remember = true)
    }

    val music = File(Environment.getExternalStorageDirectory(), "Music")
    val start = if (music.isDirectory) music else Environment.getExternalStorageDirectory()
    navigate(start, remember = false)
  }

  private fun navigate(dir: File, remember: Boolean) {
    if (remember) history.addLast(current)
    current = dir
    val children = dir.listFiles { file -> file.isDirectory && !file.name.startsWith(".") }
      ?.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
      ?: emptyList()
    entries = children
    pathView.text = current.absolutePath
    listView.adapter = ArrayAdapter(
      this,
      android.R.layout.simple_list_item_1,
      children.map { it.name }
    )
    if (children.isEmpty() && !dir.canRead()) {
      Toast.makeText(
        this,
        "Folder tidak terbaca — izin penyimpanan belum diberikan",
        Toast.LENGTH_LONG
      ).show()
    }
  }

  private fun goUp() {
    val previous = history.removeLastOrNull()
    if (previous != null) {
      navigate(previous, remember = false)
    } else {
      val parent = current.parentFile
      if (parent != null && parent.canRead()) {
        navigate(parent, remember = false)
      } else {
        finish()
      }
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    if (history.isNotEmpty()) {
      goUp()
    } else {
      setResult(RESULT_CANCELED)
      super.onBackPressed()
    }
  }
}
