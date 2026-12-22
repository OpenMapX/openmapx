package org.openmapx.androidauto

import android.app.ActivityManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

/** Bounded Expo transport between the shared JS authority and connected car sessions. */
class OpenMapXAndroidAutoModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OpenMapXAndroidAuto")
    Events("onCommand")
    AsyncFunction("isConnected") { CarState.connected }.runOnQueue(Queues.MAIN)
    // A location foreground service may start while the process is foreground:
    // a focused phone Activity, or the car host binding a visible car session.
    AsyncFunction("startEligible") {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        val carForeground =
          CarState.connected &&
            state.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
        // expo-location tracks foreground state from Activity events only and
        // would refuse the location service a visible car session may start.
        if (carForeground) markLocationForeground()
        appContext.currentActivity?.hasWindowFocus() == true || carForeground
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("destinations") { json: String ->
        require(json.toByteArray().size <= 64 * 1024)
        val value = JSONObject(json)
        if (CarState.destinations.optString("account") != value.optString("account")) {
          CarState.result = JSONObject()
          CarState.clearPlan()
          CarState.command("destinations-changed")
        }
        CarState.destinations = value
        CarState.locale =
          (CarState.projection ?: CarState.destinations).optString("locale", CarState.locale)
        CarState.units =
          (CarState.projection ?: CarState.destinations).optString("units", CarState.units)
        CarState.changed()
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("result") { json: String ->
        require(json.toByteArray().size <= 64 * 1024)
        val value = JSONObject(json)
        if (!value.has("planId") || value.opt("planId") == CarState.planId) {
          CarState.result = value
          CarState.changed()
        }
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("runtimeReady") {
        android.util.Log.i(
          "OpenMapXCar",
          "car coordinator composed; activityPresent=${appContext.currentActivity != null}",
        )
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("configure") { origin: String, locale: String, units: String ->
        require(locale in listOf("en", "de") && units in listOf("metric", "imperial"))
        CarState.locale = locale
        CarState.units = units
        val uri = android.net.Uri.parse(origin)
        require(
          uri.scheme in listOf("https", "http") && uri.host != null && uri.path.isNullOrEmpty()
        )
        CarState.changeOrigin(origin)
        CarState.changed()
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("publish") { json: String ->
        require(json.toByteArray().size <= 8 * 1024 * 1024)
        CarState.publish(JSONObject(json))
      }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("preview") { json: String -> CarState.replacePreview(json) }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("requestCredits") { plan: String, index: Int, promise: Promise ->
        val request = CarState.requestCredits
        if (!CarState.connected || request == null || !CarState.credits.eligible(plan, index)) {
          promise.resolve(null)
        } else request(plan, index) { result -> promise.resolve(result) }
      }
      .runOnQueue(Queues.MAIN)
    // Called synchronously by the coordinator after awaits. Never wait for the UI thread.
    Function("creditsCurrent") { token: String -> token == CarState.credits.token }
    AsyncFunction("acknowledge") { command: String -> CarState.acknowledge(command) }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("detach") { CarState.listener = null }.runOnQueue(Queues.MAIN)
    AsyncFunction("attach") {
        CarState.listener = { sendEvent("onCommand", mapOf("command" to it)) }
        CarState.drain()
        CarState.command("attach")
        // A JS runtime that attaches later still learns the session is a test drive.
        if (CarState.autoDrive) CarState.command("auto-drive")
      }
      .runOnQueue(Queues.MAIN)
    OnDestroy { CarState.listener = null }
  }
}

/** Missing or changed expo-location internals leave the start refused, never crash. */
private fun markLocationForeground() {
  runCatching {
    val singleton = Class.forName("expo.modules.location.AppForegroundedSingleton")
    singleton
      .getMethod("setForegrounded", Boolean::class.javaPrimitiveType)
      .invoke(singleton.getField("INSTANCE").get(null), true)
  }
    .onFailure { android.util.Log.w("OpenMapXCar", "location foreground marker unavailable") }
}
