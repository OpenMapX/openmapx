package org.openmapx.androidauto

import android.graphics.Rect
import androidx.car.app.SurfaceContainer
import androidx.car.app.navigation.model.NavigationTemplate
import androidx.car.app.testing.TestCarContext
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CarProofTest {
  @Test
  fun activeAndReroutingTemplatesAreValidInDebug() {
    val context =
      TestCarContext.createCarContext(org.robolectric.RuntimeEnvironment.getApplication())
    context.applicationInfo.flags =
      context.applicationInfo.flags or android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE
    val p =
      JSONObject()
        .put("instruction", "Turn right")
        .put("maneuverIcon", "TurnRight")
        .put("remainingDistance", 200)
        .put("remainingSeconds", 20)
        .put("etaMs", 1700000000000)
    try {
      CarState.projection = null
      val screen = NavigationScreen(context)
      assertTrue(screen.onGetTemplate() is NavigationTemplate)
      CarState.projection = p
      assertTrue(screen.onGetTemplate() is NavigationTemplate)
      p.put("rerouting", true)
      assertTrue(screen.onGetTemplate() is NavigationTemplate)
      assertTrue(CarTripMapper.trip(org.robolectric.RuntimeEnvironment.getApplication(), p, "Destination").isLoading)
    } finally {
      CarState.projection = null
    }
  }

  @Test
  fun destroyedSurfaceHasNoPositionToReplayWhenRecreatedOnAnotherServer() {
    val context =
      TestCarContext.createCarContext(org.robolectric.RuntimeEnvironment.getApplication())
    val host = CarSurfaceHost(context) {}
    val original = CarState.origin
    try {
      CarState.origin = "https://a.example"
      val fix = JSONObject().put("type", "car-position")
      host.position(fix)
      assertEquals(fix, ReflectionHelpers.getField<JSONObject>(host, "lastPosition"))
      host.onSurfaceDestroyed(SurfaceContainer(null, 800, 480, 160))
      CarState.changeOrigin("https://b.example")
      CarState.changed()
      // No live WebView exists during the switch. Check the value car-ready
      // would replay when a new surface connects.
      assertNull(ReflectionHelpers.getField<JSONObject?>(host, "lastPosition"))
    } finally {
      host.dispose()
      CarState.origin = original
    }
  }

  @Test
  fun rendererRejectsSnapshotsAndStopsFromAnotherServer() {
    val original = CarState.origin
    val current = JSONObject().put("type", "snapshot.update")
    try {
      CarState.changeOrigin("https://a.example")
      val other = JSONObject().put("origin", "https://b.example")
      CarState.publish(other.put("message", JSONObject()))
      assertNull(CarState.snapshot)
      CarState.publish(JSONObject().put("origin", CarState.origin).put("message", current))
      CarState.publish(other.put("message", JSONObject.NULL))
      assertEquals(current, CarState.snapshot)
    } finally {
      CarState.origin = original
      CarState.snapshot = null
    }
  }

  @Test
  fun cssInsetsAreEdgeDistances() {
    val value = CarViewport.insets(Rect(20, 10, 760, 440), 800, 480, 2f)
    assertEquals(10.0, value.getDouble("left"), 0.0)
    assertEquals(20.0, value.getDouble("bottom"), 0.0)
  }

}
