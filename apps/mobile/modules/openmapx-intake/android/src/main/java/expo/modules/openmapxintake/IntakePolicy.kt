package expo.modules.openmapxintake

import java.util.Locale

class IntakeFailure(val code: String) : Exception(code)
object IntakePolicy {
  const val FILE_BYTES = 5 * 1024 * 1024
  const val TEXT_BYTES = 8192
  const val TEXT_LENGTH = 4096
  const val CHUNK_BYTES = 24576
  const val INBOX_BYTES = 20 * 1024 * 1024
  const val CONTENT_ITEMS = 8
  const val ERROR_ITEMS = 2
  const val TTL_MS = 24 * 60 * 60 * 1000L
  const val COPY_TIMEOUT_MS = 10000L
  // Only the canonical lowercase UUIDv4 strings created by the inbox address files.
  val ids = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
  val errors = setOf("unsupported", "too-large", "too-many", "inbox-full", "unreadable", "expired", "unavailable", "invalid-data")
  fun name(raw: String): String {
    val leaf = raw.substringAfterLast('/').substringAfterLast('\\')
    val clean = leaf.filter {
      it.code >= 32 && it.code != 0xFEFF && it.code !in 0x7F..0x9F && it.code !in 0x2028..0x202E && it.code !in 0x2066..0x2069
    }
    // Never truncate into an apparent geographic extension (e.g. .gpx.exe).
    return clean.trim().takeIf { it.length <= 128 } ?: ""
  }
  fun format(name: String): String {
    if (name.lastIndexOf('.') <= 0) throw IntakeFailure("unsupported")
    return when (name.substringAfterLast('.').lowercase(Locale.ROOT)) {
      "gpx" -> "gpx"; "geojson" -> "geojson"; "kml" -> "kml"
      else -> throw IntakeFailure("unsupported")
    }
  }
}
