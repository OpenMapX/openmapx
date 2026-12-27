package expo.modules.openmapxfilesave

import java.io.File
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.channels.Channels

/**
 * The one file the page is handing over. Its name is removed from [directory]
 * before anything is written, so the system frees its bytes when it is closed,
 * also when the app is killed.
 */
internal class FileDraft(private val directory: () -> File) {
  private var file: RandomAccessFile? = null

  /**
   * Offset 0 starts a new file. Any other offset must continue this one. If the
   * bytes do not fit, the file is dropped, so that no part of it can be saved.
   */
  @Synchronized
  fun append(offset: Int, bytes: ByteArray): Boolean {
    if (offset == 0) {
      discard()
      file = openUnnamed()
    }
    val added = runCatching { file?.add(offset.toLong(), bytes) }.getOrNull() == true
    if (!added) discard()
    return added
  }

  private fun RandomAccessFile.add(start: Long, bytes: ByteArray): Boolean {
    if (bytes.isEmpty() || start != length() || start + bytes.size > MAX_BYTES) return false
    seek(start)
    write(bytes)
    return true
  }

  /**
   * Gives the finished file away. What the page sends from then on is another
   * file. One that is not [byteLength] long is dropped.
   */
  @Synchronized
  fun take(byteLength: Long): RandomAccessFile? {
    if (file?.length() != byteLength) discard()
    return file.also { file = null }
  }

  @Synchronized
  fun discard() {
    file?.close()
    file = null
  }

  private fun openUnnamed(): RandomAccessFile {
    val path = File.createTempFile("file-save", null, directory())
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

/** Copies the file to the document that [open] opens and tells whether all of it arrived. */
internal fun RandomAccessFile.copyTo(open: () -> OutputStream?): Boolean = runCatching {
  seek(0)
  open()?.use { Channels.newInputStream(channel).copyTo(it) } == length()
}.getOrDefault(false)

/**
 * Whether a document belongs to another app. The app must not write to one of
 * its own files. `0@name` is the provider `name` of the user 0.
 */
internal fun isForeign(scheme: String?, authority: String?, isOwn: (String) -> Boolean): Boolean {
  val provider = authority.orEmpty().substringAfterLast('@')
  return scheme == "content" && provider.isNotEmpty() && !isOwn(provider)
}
