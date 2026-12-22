package org.openmapx.androidauto

import org.json.JSONObject

/**
 * Main-thread authority for the active document. Only the current token is read by
 * the JS queue. A negative decision closes a probe forever, even on an A-B-A change.
 */
class CarCreditGate {
  private var sequence = 0L
  private var current: JSONObject? = null
  private var revision = 0L
  private var rejected = false
  private var pending: ((String?) -> Unit)? = null

  @Volatile var token: String? = null
    private set

  fun reset() {
    token = null
    current = null
    rejected = false
    revision = 0L
    finish(null)
  }

  private fun finish(result: String?) {
    val callback = pending
    pending = null
    callback?.invoke(result)
  }

  fun eligible(planId: String, selected: Int): Boolean =
    token != null && current?.opt("planId") == planId && current?.opt("selected") == selected

  fun probe(
    document: Long,
    viewport: Long,
    planId: String,
    selected: Int,
    callback: ((String?) -> Unit)? = null,
  ): JSONObject {
    reset()
    pending = callback
    return JSONObject()
      .put("v", 1)
      .put("type", "car-credit-probe")
      .put("documentGeneration", document)
      .put("viewportRevision", viewport)
      .put("probeId", ++sequence)
      .put("planId", planId)
      .put("selected", selected)
      .also { current = it }
  }

  fun expire(probe: JSONObject): Boolean {
    if (pending == null || current !== probe) return false
    reset()
    return true
  }

  private fun matches(data: JSONObject): Boolean {
    val expected = current ?: return false
    return listOf("v", "documentGeneration", "viewportRevision", "probeId", "selected").all {
      data.integer(it) == expected.getLong(it)
    } && data.opt("planId") == expected.opt("planId")
  }

  /** Renderer recovered after a refusal. Only a new host probe may approve it. */
  fun remeasure(data: JSONObject): Boolean =
    rejected && data.length() == 8 && data.opt("type") == "car-credit-changed" &&
      matches(data) && (data.integer("creditRevision") ?: 0L) > revision

  fun receive(data: JSONObject): Boolean {
    if (data.length() != 9 || data.opt("type") != "car-credit-status" || !matches(data)) return false
    val next = data.integer("creditRevision") ?: return false
    val fits = data.opt("fits") as? Boolean ?: return false
    if (next < 1L || next < revision || rejected || (fits && token != null)) return false
    revision = next
    rejected = !fits
    token = if (fits) "$sequence:$revision" else null
    finish(token)
    return true
  }
}

/** JSONObject.optInt would coerce numeric strings and fractions. */
internal fun JSONObject.integer(key: String): Long? =
  when (val value = opt(key)) {
    is Int -> value.toLong()
    is Long -> value.takeIf { it in 0..9007199254740991L }
    else -> null
  }
