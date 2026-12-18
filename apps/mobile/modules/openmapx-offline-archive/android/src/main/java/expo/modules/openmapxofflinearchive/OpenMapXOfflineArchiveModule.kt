package expo.modules.openmapxofflinearchive

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import kotlin.math.floor

class OpenMapXOfflineArchiveModule : Module() {
  private fun store(): ArchiveStore {
    val context = appContext.reactContext ?: throw ArchiveStoreFailure("unavailable")
    return ArchiveStore(File(context.noBackupFilesDir, "offline"))
  }

  private fun exactLong(value: Double): Long {
    if (!value.isFinite() || value < 0.0 || floor(value) != value || value > ArchiveStore.MAX_ARCHIVE_BYTES.toDouble()) {
      throw ArchiveStoreFailure("invalid-data")
    }
    return value.toLong()
  }

  private fun execute(work: (ArchiveStore) -> Map<String, Any?>): Map<String, Any?> = try {
    work(store())
  } catch (e: ArchiveStoreFailure) {
    mapOf("errorCode" to e.code)
  } catch (_: Exception) {
    mapOf("errorCode" to "unavailable")
  }

  override fun definition() = ModuleDefinition {
    Name("OpenMapXOfflineArchive")

    AsyncFunction("isAvailableAsync") {
      try {
        store()
        true
      } catch (_: Exception) {
        false
      }
    }

    AsyncFunction("listPackagesAsync") { instanceKey: String ->
      execute { mapOf("records" to it.listPackages(instanceKey)) }
    }

    AsyncFunction("getPackageAsync") { instanceKey: String, packageId: String ->
      execute { it.getPackage(instanceKey, packageId) }
    }

    AsyncFunction("putPackageAsync") { instanceKey: String, packageId: String, recordJson: String ->
      execute { it.putPackage(instanceKey, packageId, recordJson) }
    }

    AsyncFunction("deletePackageAsync") { instanceKey: String, packageId: String ->
      execute { it.deletePackage(instanceKey, packageId) }
    }

    AsyncFunction("statArchiveAsync") { instanceKey: String, packageId: String, stage: String ->
      execute { it.statArchive(instanceKey, packageId, stage) }
    }

    AsyncFunction("readArchiveAsync") {
        instanceKey: String,
        packageId: String,
        stage: String,
        offset: Double,
        length: Int ->
      execute { it.readArchive(instanceKey, packageId, stage, exactLong(offset), length) }
    }

    AsyncFunction("appendArchiveAsync") {
        instanceKey: String,
        packageId: String,
        base64Data: String,
        expectedByteLength: Int ->
      execute { it.appendArchive(instanceKey, packageId, base64Data, expectedByteLength) }
    }

    AsyncFunction("truncateArchiveAsync") { instanceKey: String, packageId: String, size: Double ->
      execute { it.truncateArchive(instanceKey, packageId, exactLong(size)) }
    }

    AsyncFunction("finalizeArchiveAsync") {
        instanceKey: String,
        packageId: String,
        expectedSha256: String,
        expectedByteLength: Double ->
      execute { it.finalizeArchive(instanceKey, packageId, expectedSha256, exactLong(expectedByteLength)) }
    }

    AsyncFunction("verifyArchiveAsync") {
        instanceKey: String,
        packageId: String,
        expectedSha256: String,
        expectedByteLength: Double ->
      execute { it.verifyArchive(instanceKey, packageId, expectedSha256, exactLong(expectedByteLength)) }
    }

    AsyncFunction("estimateStorageAsync") { instanceKey: String ->
      execute { it.estimateStorage(instanceKey) }
    }

    AsyncFunction("readGlyphAsync") {
        instanceKey: String,
        version: String,
        assetKey: String,
        offset: Double ->
      execute { it.readGlyph(instanceKey, version, assetKey, exactLong(offset)) }
    }

    AsyncFunction("writeGlyphAsync") {
        instanceKey: String,
        version: String,
        assetKey: String,
        offset: Double,
        base64Data: String,
        expectedByteLength: Int,
        eof: Boolean ->
      execute {
        it.writeGlyph(
          instanceKey,
          version,
          assetKey,
          exactLong(offset),
          base64Data,
          expectedByteLength,
          eof,
        )
      }
    }

    AsyncFunction("deleteGlyphAsync") { instanceKey: String, version: String, assetKey: String? ->
      execute { it.deleteGlyph(instanceKey, version, assetKey) }
    }

    AsyncFunction("deleteInstanceAsync") { instanceKey: String ->
      execute { it.deleteInstance(instanceKey) }
    }
  }
}
