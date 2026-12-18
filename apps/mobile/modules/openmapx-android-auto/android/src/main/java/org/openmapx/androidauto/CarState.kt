package org.openmapx.androidauto

import org.json.JSONObject

/** Main-thread mailbox; a late JS listener drains commands rather than losing host stop. */
object CarState {
  var destinations = JSONObject()
  var result = JSONObject()
  var connected = false
  /** Android Auto's test-drive mode (`onAutoDriveEnabled`), until the car session ends. */
  var autoDrive = false
  /** OpenMapX is the app on the car screen (session started), not just connected. */
  var visible = false
  var locale = "en"
  var units = "metric"
  var projection: JSONObject? = null
  var snapshot: JSONObject? = null
  var preview: JSONObject =
    JSONObject().put("v", 1).put("type", "car-preview").put("routes", org.json.JSONArray())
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
    result = JSONObject()
  }

  fun changeOrigin(next: String) {
    if (origin != next) {
      // The phone may have published places before the first car connection.
      // Refill from the selected instance, retaining a cold-start stop request.
      if (origin != null) pending.removeAll { it.startsWith("car:") || it == "stop" }
      destinations = JSONObject()
      result = JSONObject()
      snapshot = null
      projection = null
      preview = JSONObject().put("v", 1).put("type", "car-preview").put("routes", org.json.JSONArray())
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
