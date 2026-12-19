package expo.modules.openmapxofflinearchive

import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest

class ArchiveStoreFailure(val code: String) : Exception(code)

/**
 * Instance-scoped native store for offline PMTiles archives, package records,
 * and glyph assets under `<noBackupFilesDir>/offline/<instance-key>/`.
 */
class ArchiveStore(directory: File) {
  companion object {
    const val CHUNK_BYTES = 24_576
    const val MAX_RECORDS = 256
    const val MAX_RECORD_JSON_BYTES = 65_536
    const val MAX_ARCHIVE_BYTES = 16L * 1024L * 1024L * 1024L
    const val MAX_GLYPH_ASSET_BYTES = 4L * 1024L * 1024L
    private const val HASH_BUFFER_BYTES = 65_536

    private val HEX_64 = Regex("^[0-9a-f]{64}$")
    private val PACKAGE_ID = Regex("^omp2-[0-9a-f]{64}$")
    private val GLYPH_VERSION = Regex("^[A-Za-z0-9_-]{1,256}$")
    private val lock = Any()

    private const val B64_ALPHABET =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    private val B64_DECODE = IntArray(128) { -1 }.apply {
      for (i in B64_ALPHABET.indices) this[B64_ALPHABET[i].code] = i
    }

    internal fun encodeBase64(bytes: ByteArray): String {
      if (bytes.isEmpty()) return ""
      val out = StringBuilder(((bytes.size + 2) / 3) * 4)
      var i = 0
      while (i < bytes.size) {
        val b0 = bytes[i].toInt() and 0xff
        val hasB1 = i + 1 < bytes.size
        val hasB2 = i + 2 < bytes.size
        val b1 = if (hasB1) bytes[i + 1].toInt() and 0xff else 0
        val b2 = if (hasB2) bytes[i + 2].toInt() and 0xff else 0
        out.append(B64_ALPHABET[b0 ushr 2])
        out.append(B64_ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
        out.append(if (hasB1) B64_ALPHABET[((b1 and 0x0f) shl 2) or (b2 ushr 6)] else '=')
        out.append(if (hasB2) B64_ALPHABET[b2 and 0x3f] else '=')
        i += 3
      }
      return out.toString()
    }

    internal fun decodeBase64(input: String): ByteArray {
      if (input.isEmpty()) return ByteArray(0)
      if (input.length % 4 != 0) throw ArchiveStoreFailure("invalid-data")
      val pad = when {
        input.endsWith("==") -> 2
        input.endsWith("=") -> 1
        else -> 0
      }
      val out = ByteArray((input.length / 4) * 3 - pad)
      var outIdx = 0
      var i = 0
      while (i < input.length) {
        val last = i + 4 == input.length
        val c0 = decodeChar(input[i])
        val c1 = decodeChar(input[i + 1])
        val c2 = if (last && pad == 2) {
          if (input[i + 2] != '=') throw ArchiveStoreFailure("invalid-data")
          0
        } else {
          decodeChar(input[i + 2])
        }
        val c3 = if (last && pad >= 1) {
          if (input[i + 3] != '=') throw ArchiveStoreFailure("invalid-data")
          0
        } else {
          decodeChar(input[i + 3])
        }
        val triple = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
        out[outIdx++] = ((triple ushr 16) and 0xff).toByte()
        if (outIdx < out.size) out[outIdx++] = ((triple ushr 8) and 0xff).toByte()
        if (outIdx < out.size) out[outIdx++] = (triple and 0xff).toByte()
        i += 4
      }
      return out
    }

    private fun decodeChar(ch: Char): Int {
      val code = ch.code
      if (code >= B64_DECODE.size) throw ArchiveStoreFailure("invalid-data")
      val value = B64_DECODE[code]
      if (value < 0) throw ArchiveStoreFailure("invalid-data")
      return value
    }
  }

  private val root: File = directory.canonicalFile.also { it.mkdirs() }

  private inline fun <T> synced(work: () -> T): T = synchronized(lock) {
    try {
      work()
    } catch (e: ArchiveStoreFailure) {
      throw e
    } catch (e: IOException) {
      val msg = e.message.orEmpty()
      if (msg.contains("ENOSPC", ignoreCase = true) || msg.contains("No space left", ignoreCase = true)) {
        throw ArchiveStoreFailure("quota-exceeded")
      }
      throw ArchiveStoreFailure("io-error")
    } catch (_: Exception) {
      throw ArchiveStoreFailure("io-error")
    }
  }

  private fun validateInstanceKey(key: String) {
    if (!HEX_64.matches(key)) throw ArchiveStoreFailure("invalid-data")
  }

  private fun validatePackageId(packageId: String) {
    if (!PACKAGE_ID.matches(packageId)) throw ArchiveStoreFailure("invalid-data")
  }

  private fun validateSha256(sha256: String) {
    if (!HEX_64.matches(sha256)) throw ArchiveStoreFailure("invalid-data")
  }

  private fun validateGlyphVersion(version: String) {
    if (!GLYPH_VERSION.matches(version)) throw ArchiveStoreFailure("invalid-data")
  }

  private fun validateStage(stage: String): String {
    if (stage != "partial" && stage != "ready") throw ArchiveStoreFailure("invalid-data")
    return stage
  }

  private fun ensureSafePath(file: File) {
    val canonical = file.canonicalFile
    val rootPath = root.path
    if (file.exists() && canonical != file.absoluteFile) {
      throw ArchiveStoreFailure("invalid-data")
    }
    if (canonical.path != rootPath && !canonical.path.startsWith("$rootPath${File.separator}")) {
      throw ArchiveStoreFailure("invalid-data")
    }
  }

  private fun instanceDir(instanceKey: String, create: Boolean): File {
    validateInstanceKey(instanceKey)
    val dir = File(root, instanceKey)
    ensureSafePath(dir)
    if (create && !dir.exists() && !dir.mkdirs()) throw ArchiveStoreFailure("io-error")
    ensureSafePath(dir)
    return dir
  }

  private fun packagesDir(instanceKey: String, create: Boolean): File {
    val dir = File(instanceDir(instanceKey, create), "packages")
    ensureSafePath(dir)
    if (create && !dir.exists() && !dir.mkdirs()) throw ArchiveStoreFailure("io-error")
    ensureSafePath(dir)
    return dir
  }

  private fun glyphsVersionDir(instanceKey: String, version: String, create: Boolean): File {
    validateGlyphVersion(version)
    val glyphs = File(instanceDir(instanceKey, create), "glyphs")
    ensureSafePath(glyphs)
    if (create && !glyphs.exists() && !glyphs.mkdirs()) throw ArchiveStoreFailure("io-error")
    ensureSafePath(glyphs)
    val dir = File(glyphs, version)
    ensureSafePath(dir)
    if (create && !dir.exists() && !dir.mkdirs()) throw ArchiveStoreFailure("io-error")
    ensureSafePath(dir)
    return dir
  }

  private fun archiveFile(instanceKey: String, packageId: String, stage: String, createDir: Boolean): File {
    validatePackageId(packageId)
    val checked = validateStage(stage)
    val dir = packagesDir(instanceKey, createDir)
    val name = if (checked == "ready") "$packageId.pmtiles" else "$packageId.pmtiles.part"
    val file = File(dir, name)
    ensureSafePath(file)
    return file
  }

  private fun recordFile(instanceKey: String, packageId: String, createDir: Boolean): File {
    validatePackageId(packageId)
    val dir = packagesDir(instanceKey, createDir)
    val file = File(dir, "$packageId.json")
    ensureSafePath(file)
    return file
  }

  private fun regularFileSize(file: File): Long? {
    ensureSafePath(file)
    if (!file.exists()) return null
    if (!file.isFile) throw ArchiveStoreFailure("invalid-data")
    return file.length()
  }

  private fun computeSha256(file: File): Pair<Long, String> {
    if (regularFileSize(file) == null) throw ArchiveStoreFailure("not-found")
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(HASH_BUFFER_BYTES)
    var total = 0L
    file.inputStream().use { input ->
      while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        if (count == 0) continue
        total += count
        digest.update(buffer, 0, count)
      }
    }
    val hex = digest.digest().joinToString("") { "%02x".format(it) }
    return total to hex
  }

  private fun atomicWrite(target: File, bytes: ByteArray) {
    ensureSafePath(target)
    val temp = File(target.parentFile, "${target.name}.tmp")
    ensureSafePath(temp)
    try {
      temp.outputStream().use { output ->
        output.write(bytes)
        output.fd.sync()
      }
      if (!temp.renameTo(target)) throw ArchiveStoreFailure("io-error")
    } finally {
      if (temp.exists()) temp.delete()
    }
  }

  private fun decodeChunk(base64Data: String, expectedByteLength: Int, allowEmpty: Boolean): ByteArray {
    if (expectedByteLength == 0) {
      if (!allowEmpty || base64Data.isNotEmpty()) throw ArchiveStoreFailure("invalid-data")
      return ByteArray(0)
    }
    if (expectedByteLength !in 1..CHUNK_BYTES) throw ArchiveStoreFailure("invalid-data")
    val decoded = decodeBase64(base64Data)
    if (decoded.size != expectedByteLength) throw ArchiveStoreFailure("invalid-data")
    return decoded
  }

  fun listPackages(instanceKey: String): List<Map<String, Any?>> = synced {
    val dir = packagesDir(instanceKey, create = false)
    if (!dir.isDirectory) return@synced emptyList()
    val files = dir.listFiles().orEmpty().sortedBy { it.name }
    val result = mutableListOf<Map<String, Any?>>()
    for (file in files) {
      if (result.size >= MAX_RECORDS) break
      if (!file.name.endsWith(".json")) continue
      val packageId = file.name.removeSuffix(".json")
      if (!PACKAGE_ID.matches(packageId)) continue
      val size = try {
        regularFileSize(file)
      } catch (_: Exception) {
        null
      } ?: continue
      if (size !in 1L..MAX_RECORD_JSON_BYTES.toLong()) continue
      val text = try {
        file.readText(Charsets.UTF_8)
      } catch (_: Exception) {
        continue
      }
      val readyBytes = regularFileSize(File(dir, "$packageId.pmtiles"))
      val partialBytes = regularFileSize(File(dir, "$packageId.pmtiles.part"))
      result += mapOf(
        "packageId" to packageId,
        "recordJson" to text,
        "readyBytes" to readyBytes,
        "partialBytes" to partialBytes,
      )
    }
    result
  }

  fun getPackage(instanceKey: String, packageId: String): Map<String, Any?> = synced {
    val file = recordFile(instanceKey, packageId, createDir = false)
    val dir = file.parentFile
    val readyBytes = regularFileSize(File(dir, "$packageId.pmtiles"))
    val partialBytes = regularFileSize(File(dir, "$packageId.pmtiles.part"))
    val size = regularFileSize(file)
    if (size == null || size !in 1L..MAX_RECORD_JSON_BYTES.toLong()) {
      return@synced mapOf(
        "recordJson" to null,
        "readyBytes" to readyBytes,
        "partialBytes" to partialBytes,
      )
    }
    mapOf(
      "recordJson" to file.readText(Charsets.UTF_8),
      "readyBytes" to readyBytes,
      "partialBytes" to partialBytes,
    )
  }

  fun putPackage(instanceKey: String, packageId: String, recordJson: String): Map<String, Any> = synced {
    val bytes = recordJson.toByteArray(Charsets.UTF_8)
    if (bytes.isEmpty() || bytes.size > MAX_RECORD_JSON_BYTES) throw ArchiveStoreFailure("invalid-data")
    val file = recordFile(instanceKey, packageId, createDir = true)
    atomicWrite(file, bytes)
    mapOf("ok" to true)
  }

  fun deletePackage(instanceKey: String, packageId: String): Map<String, Any> = synced {
    validatePackageId(packageId)
    val dir = packagesDir(instanceKey, create = false)
    if (!dir.exists()) return@synced mapOf("ok" to true)
    for (name in listOf("$packageId.json", "$packageId.pmtiles", "$packageId.pmtiles.part")) {
      val file = File(dir, name)
      ensureSafePath(file)
      if (file.exists() && !file.delete()) throw ArchiveStoreFailure("io-error")
    }
    mapOf("ok" to true)
  }

  fun statArchive(instanceKey: String, packageId: String, stage: String): Map<String, Any> = synced {
    val file = archiveFile(instanceKey, packageId, stage, createDir = false)
    val size = regularFileSize(file) ?: return@synced mapOf("exists" to false, "byteLength" to 0L)
    mapOf("exists" to true, "byteLength" to size)
  }

  fun readArchive(
    instanceKey: String,
    packageId: String,
    stage: String,
    offset: Long,
    length: Int,
  ): Map<String, Any> = synced {
    if (offset !in 0L..MAX_ARCHIVE_BYTES || length !in 1..CHUNK_BYTES) {
      throw ArchiveStoreFailure("invalid-data")
    }
    val checked = validateStage(stage)
    val file = archiveFile(instanceKey, packageId, checked, createDir = false)
    val fileSize = regularFileSize(file)
    if (fileSize == null) {
      if (checked == "ready") throw ArchiveStoreFailure("not-found")
      return@synced mapOf("offset" to offset, "data" to "", "byteLength" to 0, "eof" to true)
    }
    if (offset >= fileSize) {
      return@synced mapOf("offset" to offset, "data" to "", "byteLength" to 0, "eof" to true)
    }
    val count = minOf(length.toLong(), fileSize - offset).toInt()
    val bytes = ByteArray(count)
    RandomAccessFile(file, "r").use { raf ->
      raf.seek(offset)
      raf.readFully(bytes)
    }
    mapOf(
      "offset" to offset,
      "data" to encodeBase64(bytes),
      "byteLength" to count,
      "eof" to (offset + count >= fileSize),
    )
  }

  fun appendArchive(
    instanceKey: String,
    packageId: String,
    base64Data: String,
    expectedByteLength: Int,
  ): Map<String, Any> = synced {
    val bytes = decodeChunk(base64Data, expectedByteLength, allowEmpty = false)
    val file = archiveFile(instanceKey, packageId, "partial", createDir = true)
    val currentSize = regularFileSize(file) ?: 0L
    val nextSize = currentSize + bytes.size
    if (nextSize > MAX_ARCHIVE_BYTES) throw ArchiveStoreFailure("quota-exceeded")
    RandomAccessFile(file, "rw").use { raf ->
      raf.seek(currentSize)
      raf.write(bytes)
    }
    mapOf("byteLength" to nextSize)
  }

  fun truncateArchive(instanceKey: String, packageId: String, size: Long): Map<String, Any> = synced {
    if (size !in 0L..MAX_ARCHIVE_BYTES) throw ArchiveStoreFailure("invalid-data")
    val file = archiveFile(instanceKey, packageId, "partial", createDir = true)
    val currentSize = regularFileSize(file) ?: 0L
    val target = minOf(size, currentSize)
    RandomAccessFile(file, "rw").use { raf ->
      raf.setLength(target)
      raf.fd.sync()
    }
    mapOf("byteLength" to target)
  }

  fun finalizeArchive(
    instanceKey: String,
    packageId: String,
    expectedSha256: String,
    expectedByteLength: Long,
  ): Map<String, Any> = synced {
    validateSha256(expectedSha256)
    if (expectedByteLength !in 1L..MAX_ARCHIVE_BYTES) throw ArchiveStoreFailure("invalid-data")
    val part = archiveFile(instanceKey, packageId, "partial", createDir = false)
    val ready = archiveFile(instanceKey, packageId, "ready", createDir = false)
    val (actualBytes, actualSha256) = computeSha256(part)
    if (actualBytes != expectedByteLength) {
      part.delete()
      throw ArchiveStoreFailure("size-mismatch")
    }
    if (actualSha256 != expectedSha256) {
      part.delete()
      throw ArchiveStoreFailure("checksum-mismatch")
    }
    RandomAccessFile(part, "rw").use { it.fd.sync() }
    if (!part.renameTo(ready)) throw ArchiveStoreFailure("io-error")
    mapOf("byteLength" to actualBytes, "sha256" to actualSha256)
  }

  fun verifyArchive(
    instanceKey: String,
    packageId: String,
    expectedSha256: String,
    expectedByteLength: Long,
  ): Map<String, Any> = synced {
    validateSha256(expectedSha256)
    if (expectedByteLength !in 1L..MAX_ARCHIVE_BYTES) throw ArchiveStoreFailure("invalid-data")
    val ready = archiveFile(instanceKey, packageId, "ready", createDir = false)
    val currentSize = regularFileSize(ready)
      ?: return@synced mapOf("ok" to false, "byteLength" to 0L, "reason" to "missing")
    if (currentSize != expectedByteLength) {
      ready.delete()
      return@synced mapOf("ok" to false, "byteLength" to currentSize, "reason" to "size-mismatch")
    }
    val (actualBytes, actualSha256) = computeSha256(ready)
    if (actualBytes != expectedByteLength) {
      ready.delete()
      return@synced mapOf("ok" to false, "byteLength" to actualBytes, "reason" to "size-mismatch")
    }
    if (actualSha256 != expectedSha256) {
      ready.delete()
      return@synced mapOf("ok" to false, "byteLength" to actualBytes, "reason" to "checksum-mismatch")
    }
    mapOf("ok" to true, "byteLength" to actualBytes)
  }

  fun estimateStorage(instanceKey: String): Map<String, Any> = synced {
    val dir = instanceDir(instanceKey, create = false)
    var usage = 0L
    if (dir.isDirectory) {
      val stack = ArrayDeque<File>()
      stack.add(dir)
      while (stack.isNotEmpty()) {
        val current = stack.removeLast()
        for (child in current.listFiles().orEmpty()) {
          if (child.canonicalFile != child.absoluteFile) continue
          if (child.isDirectory) stack.add(child)
          else if (child.isFile) usage += child.length()
        }
      }
    }
    val result = mutableMapOf<String, Any>("usage" to usage)
    val available = root.usableSpace
    if (available >= 0L) result["available"] = available
    result
  }

  fun readGlyph(
    instanceKey: String,
    version: String,
    assetKey: String,
    offset: Long,
  ): Map<String, Any> = synced {
    validateSha256(assetKey)
    if (offset !in 0L..MAX_GLYPH_ASSET_BYTES) throw ArchiveStoreFailure("invalid-data")
    val dir = glyphsVersionDir(instanceKey, version, create = false)
    val file = File(dir, assetKey)
    val totalBytes = regularFileSize(file)
    if (totalBytes == null || totalBytes > MAX_GLYPH_ASSET_BYTES) {
      return@synced mapOf(
        "exists" to false,
        "offset" to offset,
        "data" to "",
        "byteLength" to 0,
        "totalBytes" to 0L,
        "eof" to true,
      )
    }
    if (offset >= totalBytes) {
      return@synced mapOf(
        "exists" to true,
        "offset" to offset,
        "data" to "",
        "byteLength" to 0,
        "totalBytes" to totalBytes,
        "eof" to true,
      )
    }
    val count = minOf(CHUNK_BYTES.toLong(), totalBytes - offset).toInt()
    val bytes = ByteArray(count)
    RandomAccessFile(file, "r").use { raf ->
      raf.seek(offset)
      raf.readFully(bytes)
    }
    mapOf(
      "exists" to true,
      "offset" to offset,
      "data" to encodeBase64(bytes),
      "byteLength" to count,
      "totalBytes" to totalBytes,
      "eof" to (offset + count >= totalBytes),
    )
  }

  fun writeGlyph(
    instanceKey: String,
    version: String,
    assetKey: String,
    offset: Long,
    base64Data: String,
    expectedByteLength: Int,
    eof: Boolean,
  ): Map<String, Any> = synced {
    validateSha256(assetKey)
    if (offset < 0L || offset + expectedByteLength > MAX_GLYPH_ASSET_BYTES) {
      throw ArchiveStoreFailure("invalid-data")
    }
    val bytes = decodeChunk(base64Data, expectedByteLength, allowEmpty = offset == 0L && eof)
    val dir = glyphsVersionDir(instanceKey, version, create = true)
    val part = File(dir, "$assetKey.part")
    val target = File(dir, assetKey)
    ensureSafePath(part)
    ensureSafePath(target)
    if (offset == 0L) {
      atomicWrite(part, bytes)
    } else {
      val currentSize = regularFileSize(part)
      if (currentSize != offset) throw ArchiveStoreFailure("invalid-data")
      RandomAccessFile(part, "rw").use { raf ->
        raf.seek(offset)
        raf.write(bytes)
      }
    }
    if (eof) {
      if (!part.renameTo(target)) throw ArchiveStoreFailure("io-error")
    }
    mapOf("ok" to true)
  }

  fun deleteGlyph(instanceKey: String, version: String, assetKey: String?): Map<String, Any> = synced {
    val dir = glyphsVersionDir(instanceKey, version, create = false)
    if (!dir.exists()) return@synced mapOf("ok" to true)
    if (assetKey != null) {
      validateSha256(assetKey)
      for (name in listOf(assetKey, "$assetKey.part")) {
        val file = File(dir, name)
        ensureSafePath(file)
        if (file.exists() && !file.delete()) throw ArchiveStoreFailure("io-error")
      }
    } else {
      if (!dir.deleteRecursively()) throw ArchiveStoreFailure("io-error")
    }
    mapOf("ok" to true)
  }

  fun deleteInstance(instanceKey: String): Map<String, Any> = synced {
    val dir = instanceDir(instanceKey, create = false)
    if (dir.exists() && !dir.deleteRecursively()) throw ArchiveStoreFailure("io-error")
    mapOf("ok" to true)
  }
}
