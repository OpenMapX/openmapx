package expo.modules.openmapxfilesave

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Process
import android.util.Base64
import android.webkit.MimeTypeMap
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.RandomAccessFile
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
  private val draft = FileDraft { context.cacheDir }

  /** Set while the dialog is open or its file is being written. */
  @Volatile private var saving: Save? = null

  private class Save(val file: RandomAccessFile, val promise: Promise) {
    /** The dialog has answered. The file is closed once all of it is written. */
    @Volatile var writing = false
  }

  // The functions run on one queue, so nothing can change a file that is being saved.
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
      val file = if (saving == null) draft.take(byteLength.toLong()) else null
      when {
        saving != null -> promise.resolve("busy")
        file == null -> promise.resolve("failed")
        else -> {
          saving = Save(file, promise)
          appContext.mainQueue.launch { openDialog(name) }
        }
      }
    }

    AsyncFunction("discardAsync") {
      draft.discard()
      true
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == SAVE_REQUEST) saving?.let { save ->
        val document = payload.data?.data
        if (payload.resultCode != Activity.RESULT_OK || document == null) {
          finish("cancelled")
        } else {
          save.writing = true
          appContext.backgroundCoroutineScope.launch {
            finish(if (write(save.file, document)) "saved" else "failed")
          }
        }
      }
    }

    // A finished activity gets no answer. A recreated one still does.
    OnActivityDestroys {
      if (saving?.writing == false && appContext.currentActivity?.isFinishing == true) {
        finish("cancelled")
      }
    }

    OnDestroy {
      draft.discard()
      saving?.takeUnless { it.writing }?.file?.close()
    }
  }

  private fun openDialog(name: String) {
    try {
      val activity = checkNotNull(appContext.currentActivity) { "No activity" }
      activity.startActivityForResult(saveDialog(name), SAVE_REQUEST)
    } catch (_: Exception) {
      finish("failed")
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

  private fun write(file: RandomAccessFile, document: Uri): Boolean = file.copyTo {
    check(isForeign(document.scheme, document.authority, ::isOwnProvider)) { "Not a document" }
    // Without "t" a longer file that is replaced keeps its end.
    context.contentResolver.openOutputStream(document, "wt")
  }

  private fun isOwnProvider(authority: String): Boolean =
    context.packageManager.resolveContentProvider(authority, 0)?.applicationInfo?.uid ==
      Process.myUid()

  private fun finish(result: String) {
    val save = saving ?: return
    save.file.close()
    saving = null
    save.promise.resolve(result)
  }
}
