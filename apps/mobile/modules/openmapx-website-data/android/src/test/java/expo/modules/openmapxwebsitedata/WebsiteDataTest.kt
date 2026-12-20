package expo.modules.openmapxwebsitedata

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

class WebsiteDataTest {
  @Test fun waitsForSiteDeletionBeforeCompleting() = runBlocking {
    val origin = "http://127.0.0.1:3100"
    lateinit var callback: Runnable
    val deletion = async(start = CoroutineStart.UNDISPATCHED) {
      removeWebsiteData(origin, true, { site, done ->
        assertEquals(origin, site)
        callback = done
      }, { error("Unexpected legacy deletion") })
    }
    assertFalse(deletion.isCompleted)
    callback.run()
    deletion.await()
  }

  @Test fun legacyDeletionIsScopedAndCannotReportSuccess() {
    val origins = mutableListOf<String>()
    assertThrows(UnsupportedOperationException::class.java) {
      runBlocking {
        removeWebsiteData("https://maps.example.org", false,
          { _, _ -> error("Site deletion unavailable") }, { origins.add(it) })
      }
    }
    assertEquals(listOf("https://maps.example.org"), origins)
  }

  @Test fun siteDeletionErrorsPropagateWithoutRetrying() {
    assertThrows(IllegalArgumentException::class.java) {
      runBlocking {
        removeWebsiteData("https://other.example", true,
          { _, _ -> throw IllegalArgumentException() }, { error("Unexpected legacy deletion") })
      }
    }
  }

  @Test fun replacesCookieWithoutReplayingValueOrLifetime() {
    assertEquals(listOf("sid=; Max-Age=0; Path=/; HttpOnly"), cookieExpirations(" sid=secret==", "example.org"))
    val expiry = "sid=; Max-Age=0; Path=/api; HttpOnly; Secure"
    assertEquals(listOf(expiry, "$expiry; Domain=.example.org"),
      cookieExpirations("sid=secret; Max-Age=999; Domain=.example.org; Path=/api; HttpOnly; Secure", "example.org"))
  }

  @Test fun hostPrefixRequiresSecureAndForbidsDomain() {
    assertEquals(listOf("__Host-sid=; Max-Age=0; Path=/; HttpOnly; Secure"),
      cookieExpirations("__Host-sid=secret; Domain=maps.example.org; Path=/", "maps.example.org"))
    assertEquals(listOf("__Secure-sid=; Max-Age=0; Path=/; HttpOnly; Secure"),
      cookieExpirations("__Secure-sid=secret", "maps.example.org"))
  }

  @Test fun leavesParentDomainCookiesAlone() {
    assertEquals(emptyList<String>(), cookieExpirations("sid=secret; Domain=.example.org; Path=/", "a.example.org"))
  }
}
