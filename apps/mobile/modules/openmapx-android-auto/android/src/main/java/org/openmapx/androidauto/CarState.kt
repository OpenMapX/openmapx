package org.openmapx.androidauto

import org.json.JSONObject

/** Main-thread mailbox; a late JS listener drains commands rather than losing host stop. */
object CarState {
  var destinations = JSONObject()
  var result = JSONObject()
  var connected = false
    set(value) {
      field = value
      if (!value) clearPlan()
    }
  /** Android Auto's test-drive mode (`onAutoDriveEnabled`), until the car session ends. */
  var autoDrive = false
  /** OpenMapX is the app on the car screen (session started), not just connected. */
  var visible = false
  var locale = "en"
  var units = "metric"
  var projection: JSONObject? = null
  var snapshot: JSONObject? = null
  const val CLEAR_PREVIEW = """{"v":1,"type":"car-preview","routes":[]}"""
  val credits = CarCreditGate()
  var requestCredits: ((String, Int, (String?) -> Unit) -> Unit)? = null
  var planId: String? = null
  var preview: JSONObject = JSONObject(CLEAR_PREVIEW)
    private set
  private var previewJson = CLEAR_PREVIEW

  fun previewFor(negotiated: Boolean): String = if (negotiated) previewJson else CLEAR_PREVIEW

  fun clearPlan() {
    planId = null
    clearPreview()
  }

  fun clearPreview() {
    credits.reset()
    preview = JSONObject(CLEAR_PREVIEW)
    previewJson = CLEAR_PREVIEW
  }

  /** Validate framing here. The JS sender and renderer independently parse
   * coordinates and captured receipts with the same versioned Zod contract. */
  fun replacePreview(json: String) {
    clearPreview()
    try {
      require(json.toByteArray().size <= 8 * 1024 * 1024)
      val next = JSONObject(json)
      require(next.integer("v") == 1L && next.opt("type") == "car-preview")
      val routes = next.getJSONArray("routes")
      if (routes.length() == 0) {
        require(next.length() == 3)
        return
      }
      require(connected && planId != null && next.opt("planId") == planId)
      val selected = requireNotNull(next.integer("selected"))
      require(next.length() == 5 && routes.length() <= 9 && selected in 0L until routes.length().toLong())
      var points = 0
      for (i in 0 until routes.length()) {
        val route = routes.getJSONObject(i)
        require(route.keys().asSequence().all { it in setOf("coordinates", "contributors", "fieldContributors", "geometryContributors") })
        require(route.has("contributors") || route.has("fieldContributors") || route.has("geometryContributors"))
        val count = route.getJSONArray("coordinates").length()
        points += count
        require(count >= 2 && points <= 100000)
      }
      preview = next
      // Avoid JSONObject's escape expansion after checking the final UTF-8 size.
      previewJson = json
    } finally {
      changed()
    }
  }

  var origin: String? = null
  /** Camera commands for the one car map surface, for screens stacked above the map screen. */
  var camera: ((String, Array<out Pair<String, Number>>) -> Unit)? = null
  var listener: ((String) -> Unit)? = null
  private val pending = linkedSetOf<String>()
  val observers = mutableSetOf<() -> Unit>()

  /**
   * A new car session starts with an empty mailbox: commands an earlier session left
   * unacknowledged (its detach or stop) must not reach this one.
   */
  fun beginSession() {
    pending.clear()
    clearPlan()
    result = JSONObject()
  }

  fun changeOrigin(next: String) {
    if (origin != next) {
      // The phone may have published places before the first car connection.
      // Refill from the selected instance, retaining a cold-start stop request.
      if (origin != null) pending.removeAll { it.startsWith("car:") || it.startsWith("stop") }
      destinations = JSONObject()
      result = JSONObject()
      snapshot = null
      projection = null
      clearPlan()
    }
    origin = next
  }

  fun publish(value: JSONObject) {
    // Drop a queued snapshot or stop after the renderer changes servers.
    if (value.optString("origin") != origin) return
    projection = CarProjection.parse(value.optJSONObject("projection"))
    snapshot = value.optJSONObject("message")
    projection?.let {
      locale = it.optString("locale", locale)
      units = it.optString("units", units)
    }
    changed()
  }

  fun command(command: String) {
    if (pending.add(command)) listener?.invoke(command)
  }

  /**
   * The host ends navigation. The command names the trip on the car screen, because
   * another may have taken its place by the time JS reads it. With no trip shown it
   * gives up a planned one.
   */
  fun stopTrip() {
    command(projection?.let { "stop:${it.optString("sessionId")}" } ?: "stop")
  }

  fun drain() {
    pending.toList().forEach { listener?.invoke(it) }
  }

  fun acknowledge(command: String) {
    pending.remove(command)
  }

  fun changed() {
    observers.toList().forEach { it() }
  }
}
