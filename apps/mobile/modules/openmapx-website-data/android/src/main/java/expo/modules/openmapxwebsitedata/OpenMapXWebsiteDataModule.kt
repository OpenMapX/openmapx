package expo.modules.openmapxwebsitedata

import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.webkit.CookieManagerCompat
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

class OpenMapXWebsiteDataModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OpenMapXWebsiteData")
    AsyncFunction("removeAsync") Coroutine { origin: String ->
      withContext(Dispatchers.Main) {
        val cookies = CookieManager.getInstance()
        // Include API-scoped cookies as well as the map's root session.
        val urls = listOf("$origin/", "$origin/api/auth/")
        val host = requireNotNull(java.net.URI(origin).host) { "Invalid origin" }.lowercase()
        val detailed = WebViewFeature.isFeatureSupported(WebViewFeature.GET_COOKIE_INFO)
        val ownCookies = {
          urls.flatMap { url ->
            if (detailed) CookieManagerCompat.getCookieInfo(cookies, url)
            else cookies.getCookie(url)?.split(';').orEmpty()
          }.flatMap { cookieExpirations(it, host) }.distinct()
        }
        val storage = WebStorage.getInstance()
        removeWebsiteData(
          origin,
          WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA),
          { site, done -> WebStorageCompat.deleteBrowsingDataForSite(storage, site, done) },
        ) { target ->
          for (expiry in ownCookies()) {
            suspendCoroutine<Unit> { done ->
              cookies.setCookie(target, expiry) { done.resume(Unit) }
            }
          }
          cookies.flush()
          storage.deleteOrigin(target)
        }
        cookies.flush()
        check(!detailed || ownCookies().isEmpty()) { "Cookies remain" }
      }
    }

    if (BuildConfig.DEBUG) {
      AsyncFunction("clearAllAsync") Coroutine { ->
        withContext(Dispatchers.Main) {
          val storage = WebStorage.getInstance()
          if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            suspendCoroutine<Unit> { done ->
              WebStorageCompat.deleteBrowsingData(storage) { done.resume(Unit) }
            }
          } else {
            storage.deleteAllData()
          }
          val cookies = CookieManager.getInstance()
          suspendCoroutine<Unit> { done -> cookies.removeAllCookies { done.resume(Unit) } }
          cookies.flush()
        }
      }
    }
  }
}

internal suspend fun removeWebsiteData(
  origin: String,
  supported: Boolean,
  deleteSite: (String, Runnable) -> Unit,
  legacyCleanup: suspend (String) -> Unit,
) {
  if (!supported) {
    // deleteOrigin only promises Web SQL. Keep the best-effort cleanup, but
    // reject removal so the server stays listed for a retry after updating WebView.
    legacyCleanup(origin)
    throw UnsupportedOperationException("WebView cannot clear site data")
  }
  suspendCoroutine<Unit> { done ->
    deleteSite(origin, Runnable { done.resume(Unit) })
  }
}

// Never replay a cookie value. Preserve the attributes needed to replace it,
// including Secure for __Host- and __Secure- cookies. A cookie set for a parent
// domain also belongs to other servers and is left alone.
internal fun cookieExpirations(info: String, host: String): List<String> {
  val fields = info.split(';').map { it.trim() }
  val name = fields.first().substringBefore('=')
  val attributes = fields.drop(1)
  val path = attributes.firstOrNull { it.startsWith("Path=", true) } ?: "Path=/"
  val secure = name.startsWith("__Host-") || name.startsWith("__Secure-") ||
    attributes.any { it.equals("Secure", true) }
  val expiry = "$name=; Max-Age=0; $path; HttpOnly" + if (secure) "; Secure" else ""
  // A reported domain can also be the host of a host-only cookie.
  val domain = attributes.firstOrNull { it.startsWith("Domain=", true) }
  if (domain != null && domain.substringAfter('=').trim().trimStart('.').lowercase() != host) return emptyList()
  return if (domain == null || name.startsWith("__Host-")) listOf(expiry)
    else listOf(expiry, "$expiry; $domain")
}
