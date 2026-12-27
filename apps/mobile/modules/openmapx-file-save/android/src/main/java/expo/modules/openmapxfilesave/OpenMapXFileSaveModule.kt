package expo.modules.openmapxfilesave

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.webkit.MimeTypeMap
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale
import kotlinx.coroutines.launch

private const val SAVE_REQUEST = 5731

/**
 * Saves a file of the page where the user wants it. The system's dialog grants
 * access to the one document the user names there, so the app needs no storage
 * permission. Until then the file is in the app's private storage.
 */
class OpenMapXFileSaveModule : Module() {
  private val context: Context
    get() = checkNotNull(appContext.reactContext) { "No context" }
  private val draft by lazy { FileDraft(context.cacheDir) }

  /** Set while the dialog is open or its file is being written. */
  @Volatile private var saving: Promise? = null

  override fun definition() = ModuleDefinition {
    Name("OpenMapXFileSave")

    AsyncFunction("appendAsync") { offset: Int, data: String ->
      when {
        saving != null -> "busy"
        draft.append(offset, Base64.decode(data, Base64.DEFAULT)) -> "appended"
        else -> "failed"
      }
    }

    AsyncFunction("saveAsync") { name: String, byteLength: Int, promise: Promise ->
      if (saving != null) {
        promise.resolve("busy")
      } else {
        saving = promise
        try {
          check(draft.length == byteLength.toLong()) { "Incomplete file" }
          val activity = checkNotNull(appContext.currentActivity) { "No activity" }
          activity.startActivityForResult(saveDialog(name), SAVE_REQUEST)
        } catch (_: Exception) {
          finish("failed")
        }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("discardAsync") {
      if (saving == null) draft.discard()
      true
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == SAVE_REQUEST && saving != null) {
        val document = payload.data?.data
        if (payload.resultCode != Activity.RESULT_OK || document == null) {
          finish("cancelled")
        } else {
          appContext.backgroundCoroutineScope.launch {
            finish(if (write(document)) "saved" else "failed")
          }
        }
      }
    }
  }

  /** The type follows from the name, so the system does not add an extension of its own. */
  private fun saveDialog(name: String): Intent {
    val extension = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
    return Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType(type ?: "application/octet-stream")
      .putExtra(Intent.EXTRA_TITLE, name)
  }

  // Without "t" a longer file that is replaced keeps its end.
  private fun write(document: Uri): Boolean =
    draft.copyTo { context.contentResolver.openOutputStream(document, "wt") }

  private fun finish(result: String) {
    draft.discard()
    val promise = saving
    saving = null
    promise?.resolve(result)
  }
}
