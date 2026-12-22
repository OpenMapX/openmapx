package expo.modules.openmapxofflinearchive

import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class ArchiveStoreTest {
  private lateinit var tempDir: File
  private lateinit var store: ArchiveStore

  private val instanceA = "a".repeat(64)
  private val instanceB = "b".repeat(64)
  private val packageId = "omp2-" + "1".repeat(64)
  private val assetKey = "c".repeat(64)

  @Before
  fun setUp() {
    tempDir = Files.createTempDirectory("openmapx-archive-test").toFile()
    store = ArchiveStore(tempDir)
  }

  @After
  fun tearDown() {
    tempDir.deleteRecursively()
  }

  private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  private val validRecord get() = """{"id":"$packageId","manifest":{"schemaVersion":2,"packageId":"$packageId"}}"""
  private fun revision() = store.getPackage(instanceA, packageId)["revision"] as String

  @Test
  fun staleDeletionPreservesActiveDownloadAndOtherEntries() {
    store.putPackage(instanceA, packageId, validRecord)
    store.putPackage(instanceB, packageId, validRecord)
    val stale = revision()
    store.appendArchive(instanceA, packageId, "YQ==", 1, stale)
    org.junit.Assert.assertThrows(ArchiveStoreFailure::class.java) { store.deletePackage(instanceA, packageId, stale) }
    assertEquals(1L, store.listPackages(instanceA).first()["partialBytes"])
    store.deletePackage(instanceA, packageId, revision())
    assertTrue(store.listPackages(instanceA).isEmpty())
    assertEquals(1, store.listPackages(instanceB).size)
  }

  @Test
  fun appendReadFinalizeAndVerify() {
    store.putPackage(instanceA, packageId, validRecord)
    val payload = ByteArray(40_000) { (it and 0xff).toByte() }
    val chunk1 = payload.copyOfRange(0, 24_576)
    val chunk2 = payload.copyOfRange(24_576, 40_000)

    assertEquals(
      24_576L,
      store.appendArchive(instanceA, packageId, ArchiveStore.encodeBase64(chunk1), chunk1.size, revision())["byteLength"],
    )
    assertEquals(
      40_000L,
      store.appendArchive(instanceA, packageId, ArchiveStore.encodeBase64(chunk2), chunk2.size, revision())["byteLength"],
    )

    val ranged = store.readArchive(instanceA, packageId, "partial", 24_500L, 200, revision())
    assertEquals(200, ranged["byteLength"])
    assertArrayEquals(
      payload.copyOfRange(24_500, 24_700),
      ArchiveStore.decodeBase64(ranged["data"] as String),
    )

    val expectedHash = sha256Hex(payload)
    val finalized = store.finalizeArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())
    assertEquals(expectedHash, finalized["sha256"])
    assertEquals(payload.size.toLong(), finalized["byteLength"])

    assertEquals(false, store.statArchive(instanceA, packageId, "partial")["exists"])
    assertEquals(true, store.statArchive(instanceA, packageId, "ready")["exists"])
    assertEquals(true, store.verifyArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())["ok"])
  }

  @Test
  fun corruptArchiveFailsFinalizeAndVerify() {
    store.putPackage(instanceA, packageId, validRecord)
    val payload = "hello offline archive".toByteArray(Charsets.UTF_8)
    val expectedHash = sha256Hex(payload)

    store.appendArchive(instanceA, packageId, ArchiveStore.encodeBase64(payload), payload.size, revision())
    try {
      store.finalizeArchive(instanceA, packageId, "0".repeat(64), payload.size.toLong(), revision())
      throw AssertionError("expected checksum-mismatch")
    } catch (e: ArchiveStoreFailure) {
      assertEquals("checksum-mismatch", e.code)
    }
    assertEquals(false, store.statArchive(instanceA, packageId, "ready")["exists"])

    // Finalize cleanly, then bit-flip on disk
    store.appendArchive(instanceA, packageId, ArchiveStore.encodeBase64(payload), payload.size, revision())
    store.finalizeArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())
    val readyFile = File(tempDir, "$instanceA/packages/$packageId.pmtiles")
    val flipped = readyFile.readBytes()
    flipped[0] = (flipped[0].toInt() xor 0xff).toByte()
    readyFile.writeBytes(flipped)

    val bitFlipResult = store.verifyArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())
    assertEquals(false, bitFlipResult["ok"])
    assertEquals("checksum-mismatch", bitFlipResult["reason"])
    assertFalse(readyFile.exists())

    // Finalize cleanly, then truncate on disk
    store.appendArchive(instanceA, packageId, ArchiveStore.encodeBase64(payload), payload.size, revision())
    store.finalizeArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())
    readyFile.writeBytes(payload.copyOf(5))

    val truncatedResult = store.verifyArchive(instanceA, packageId, expectedHash, payload.size.toLong(), revision())
    assertEquals(false, truncatedResult["ok"])
    assertEquals("size-mismatch", truncatedResult["reason"])
    assertFalse(readyFile.exists())
  }

  @Test
  fun instanceIsolationAndDeletion() {
    store.putPackage(instanceA, packageId, """{"server":"a"}""")
    store.writeGlyph(
      instanceA,
      "glyphs-v1",
      assetKey,
      0L,
      ArchiveStore.encodeBase64("glyph".toByteArray()),
      5,
      true,
    )

    assertTrue(store.listPackages(instanceB).isEmpty())
    assertEquals(false, store.readGlyph(instanceB, "glyphs-v1", assetKey, 0L)["exists"])

    store.putPackage(instanceB, packageId, """{"server":"b"}""")
    store.deleteInstance(instanceA)
    assertTrue(store.listPackages(instanceA).isEmpty())
    assertEquals(1, store.listPackages(instanceB).size)
  }

  @Test
  fun multiChunkGlyphWriteReadAndDelete() {
    val data = ByteArray(30_000) { ((it * 7) and 0xff).toByte() }
    val part1 = data.copyOfRange(0, 24_576)
    val part2 = data.copyOfRange(24_576, 30_000)

    store.writeGlyph(instanceA, "glyphs-v1", assetKey, 0L, ArchiveStore.encodeBase64(part1), part1.size, false)
    assertEquals(false, store.readGlyph(instanceA, "glyphs-v1", assetKey, 0L)["exists"])

    store.writeGlyph(
      instanceA,
      "glyphs-v1",
      assetKey,
      part1.size.toLong(),
      ArchiveStore.encodeBase64(part2),
      part2.size,
      true,
    )

    val r1 = store.readGlyph(instanceA, "glyphs-v1", assetKey, 0L)
    assertEquals(true, r1["exists"])
    assertEquals(false, r1["eof"])
    assertEquals(30_000L, r1["totalBytes"])
    val r2 = store.readGlyph(instanceA, "glyphs-v1", assetKey, 24_576L)
    assertEquals(true, r2["eof"])
    val combined = ArchiveStore.decodeBase64(r1["data"] as String) + ArchiveStore.decodeBase64(r2["data"] as String)
    assertArrayEquals(data, combined)

    store.deleteGlyph(instanceA, "glyphs-v1", null)
    assertEquals(false, store.readGlyph(instanceA, "glyphs-v1", assetKey, 0L)["exists"])
  }

  @Test
  fun unparseableEntriesRemainDiscoverableAndProtected() {
    val dir = File(tempDir, "$instanceA/packages").apply { mkdirs() }
    val partial = File(dir, "$packageId.pmtiles.part")
    val ready = File(dir, "$packageId.pmtiles")
    val record = File(dir, "$packageId.json")
    val payload = byteArrayOf(1, 2, 3)
    partial.writeBytes(payload)
    val other = "omp2-" + "2".repeat(64)
    File(dir, "$other.json").writeText("readable")
    File(dir, "bad.json").writeText("")
    Files.createSymbolicLink(File(dir, "omp2-$instanceB.pmtiles").toPath(), partial.toPath())
    assertEquals(2, store.listPackages(instanceA).size)
    assertEquals(3L, store.listPackages(instanceA).first()["partialBytes"])
    ready.writeBytes(payload)
    val future = """{"id":"$packageId","manifest":{"packageId":"$packageId","schemaVersion":3}}""".toByteArray()
    for (bytes in listOf(byteArrayOf(), byteArrayOf(-1), ByteArray(65537), future)) {
      record.writeBytes(bytes)
      val entries = store.listPackages(instanceA)
      assertEquals(2, entries.size)
      assertEquals(3L, entries.first()["readyBytes"])
      if (bytes != future) assertEquals(true, entries.first()["unreadable"])
      for (action in listOf(
        { store.putPackage(instanceA, packageId, "{}") },
        { store.appendArchive(instanceA, packageId, "YQ==", 1) },
        { store.truncateArchive(instanceA, packageId, 0) },
        { store.finalizeArchive(instanceA, packageId, sha256Hex(payload), 3) },
        { store.verifyArchive(instanceA, packageId, instanceB, 3) },
      )) {
        try {
          action()
          throw AssertionError("expected refusal")
        } catch (e: ArchiveStoreFailure) {
          assertEquals("invalid-data", e.code)
        }
      }
      assertArrayEquals(payload, ready.readBytes())
      assertArrayEquals(payload, partial.readBytes())
      assertArrayEquals(bytes, record.readBytes())
    }
  }

  @Test
  fun overflowIsReported() {
    val dir = File(tempDir, "$instanceA/packages").apply { mkdirs() }
    for (index in 0..256) File(dir, "omp2-%064x.json".format(index)).writeText("")
    org.junit.Assert.assertThrows(ArchiveStoreFailure::class.java) { store.listPackages(instanceA) }
  }

  @Test
  fun rejectsTraversalIdentifiers() {
    for (block in listOf(
      { store.listPackages("../escape") },
      { store.getPackage(instanceA, "../bad") },
      { store.readGlyph(instanceA, "../bad", assetKey, 0L) },
    )) {
      try {
        block()
        throw AssertionError("expected invalid-data")
      } catch (e: ArchiveStoreFailure) {
        assertEquals("invalid-data", e.code)
      }
    }
  }
}
