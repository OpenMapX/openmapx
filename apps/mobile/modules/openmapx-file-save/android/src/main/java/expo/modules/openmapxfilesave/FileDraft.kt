package expo.modules.openmapxfilesave

import java.io.File
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.channels.Channels

/**
 * The one file the page is handing over, until it is saved or dropped. Its name
 * is removed from [directory] before anything is written, so the system frees
 * its bytes when it is closed, also when the app is killed.
 */
internal class FileDraft(private val directory: File) {
  private var file: RandomAccessFile? = null

  @get:Synchronized
  val length: Long get() = file?.length() ?: 0

  /** Offset 0 starts a new file. Any other offset must continue this one. */
  @Synchronized
  fun append(offset: Int, bytes: ByteArray): Boolean {
    if (offset == 0) {
      discard()
      file = openUnnamed()
    }
    val file = file ?: return false
    val start = offset.toLong()
    if (bytes.isEmpty() || start != file.length() || start + bytes.size > MAX_BYTES) return false
    file.seek(start)
    file.write(bytes)
    return true
  }

  /** Copies the file to the document that [open] opens and tells whether all of it arrived. */
  @Synchronized
  fun copyTo(open: () -> OutputStream?): Boolean {
    val source = file ?: return false
    return runCatching {
      source.seek(0)
      val copied = open()?.use { Channels.newInputStream(source.channel).copyTo(it) }
      copied == source.length()
    }.getOrDefault(false)
  }

  @Synchronized
  fun discard() {
    file?.close()
    file = null
  }

  private fun openUnnamed(): RandomAccessFile {
    val path = File.createTempFile("file-save", null, directory)
    try {
      return RandomAccessFile(path, "rw")
    } finally {
      check(path.delete()) { "Could not remove the name" }
    }
  }

  companion object {
    /** `MAX_SAVED_FILE_BYTES` in `packages/core/src/navigation/nativeFile.ts`. */
    const val MAX_BYTES = 50L * 1024 * 1024
  }
}
