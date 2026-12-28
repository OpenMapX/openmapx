package expo.modules.openmapxfilesave

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FileDraftTest {
  @get:Rule val temp = TemporaryFolder()

  private val draft by lazy { FileDraft { temp.root } }

  private fun taken(byteLength: Long): RandomAccessFile = checkNotNull(draft.take(byteLength))

  private fun bytesOf(file: RandomAccessFile): ByteArray {
    val document = ByteArrayOutputStream()
    assertTrue(file.copyTo { document })
    return document.toByteArray()
  }

  @Test fun collectsTheFileAndCopiesIt() {
    assertTrue(draft.append(0, byteArrayOf(1, 2)))
    assertTrue(draft.append(2, byteArrayOf(3)))
    assertArrayEquals(byteArrayOf(1, 2, 3), bytesOf(taken(3)))
  }

  @Test fun nothingThePageSendsChangesAFileThatWasTaken() {
    draft.append(0, byteArrayOf(1, 2))
    val file = taken(2)
    assertFalse(draft.append(2, byteArrayOf(3)))
    assertTrue(draft.append(0, byteArrayOf(9)))
    draft.discard()
    assertArrayEquals(byteArrayOf(1, 2), bytesOf(file))
  }

  @Test fun givesOnlyACompleteFileAwayAndDropsAnother() {
    assertNull(draft.take(0))
    draft.append(0, byteArrayOf(1, 2))
    assertNull(draft.take(3))
    assertNull(draft.take(2))
  }

  @Test fun leavesNothingForAKilledAppToLoseTrackOf() {
    draft.append(0, byteArrayOf(1))
    assertEquals(0, temp.root.list()?.size)
  }

  @Test fun offsetZeroStartsANewFile() {
    draft.append(0, byteArrayOf(1, 2, 3))
    assertTrue(draft.append(0, byteArrayOf(4)))
    assertArrayEquals(byteArrayOf(4), bytesOf(taken(1)))
  }

  @Test fun aRefusedPartDropsTheFile() {
    val parts = listOf(5 to byteArrayOf(2), 1 to byteArrayOf(), 1 to ByteArray(FileDraft.MAX_BYTES.toInt()))
    for ((offset, bytes) in parts) {
      assertTrue(draft.append(0, byteArrayOf(1)))
      assertFalse(draft.append(offset, bytes))
      assertNull(draft.take(1))
    }
    assertFalse(draft.append(1, byteArrayOf(2)))
  }

  @Test fun tellsThatADocumentHoldsOnlyAPart() {
    draft.append(0, byteArrayOf(1))
    val file = taken(1)
    val full = object : OutputStream() {
      override fun write(byte: Int) {
        throw IOException("disk full")
      }
    }
    assertFalse(file.copyTo { full })
    assertFalse(file.copyTo { throw SecurityException() })
  }

  /** Opening a document empties it. */
  @Test fun opensNoDocumentWithoutAFileToRead() {
    draft.append(0, byteArrayOf(1))
    val file = taken(1)
    file.close()
    var opened = false
    assertFalse(file.copyTo { ByteArrayOutputStream().also { opened = true } })
    assertFalse(opened)
  }

  @Test fun writesOnlyToDocumentsOfOtherApps() {
    val isOwn = { authority: String -> authority == "org.openmapx.files" }
    assertTrue(isForeign("content", "com.android.externalstorage.documents", isOwn))
    assertFalse(isForeign("content", "org.openmapx.files", isOwn))
    assertFalse(isForeign("content", "0@org.openmapx.files", isOwn))
    assertFalse(isForeign("content", "", isOwn))
    assertFalse(isForeign("content", null, isOwn))
    assertFalse(isForeign("file", "com.android.externalstorage.documents", isOwn))
  }
}
