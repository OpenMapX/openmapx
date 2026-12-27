package expo.modules.openmapxfilesave

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FileDraftTest {
  @get:Rule val temp = TemporaryFolder()

  private val draft by lazy { FileDraft(temp.root) }

  @Test fun collectsTheFileAndCopiesIt() {
    assertTrue(draft.append(0, byteArrayOf(1, 2)))
    assertTrue(draft.append(2, byteArrayOf(3)))
    val document = ByteArrayOutputStream()
    assertTrue(draft.copyTo { document })
    assertArrayEquals(byteArrayOf(1, 2, 3), document.toByteArray())
  }

  @Test fun leavesNothingForAKilledAppToLoseTrackOf() {
    draft.append(0, byteArrayOf(1))
    assertEquals(0, temp.root.list()?.size)
  }

  @Test fun offsetZeroStartsANewFile() {
    draft.append(0, byteArrayOf(1, 2, 3))
    assertTrue(draft.append(0, byteArrayOf(4)))
    assertEquals(1L, draft.length)
  }

  @Test fun refusesAGapAndTooLargeAFile() {
    draft.append(0, byteArrayOf(1))
    assertFalse(draft.append(5, byteArrayOf(2)))
    assertFalse(draft.append(1, ByteArray(FileDraft.MAX_BYTES.toInt())))
    assertEquals(1L, draft.length)
  }

  @Test fun tellsThatADocumentHoldsOnlyAPart() {
    draft.append(0, byteArrayOf(1))
    val full = object : OutputStream() {
      override fun write(byte: Int) {
        throw IOException("disk full")
      }
    }
    assertFalse(draft.copyTo { full })
    assertFalse(draft.copyTo { throw SecurityException() })
  }

  @Test fun opensNoDocumentWithoutAFileToWrite() {
    draft.append(0, byteArrayOf(1))
    draft.discard()
    assertFalse(draft.copyTo { error("opened, and so emptied") })
    assertEquals(0L, draft.length)
  }
}
