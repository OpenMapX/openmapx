package org.openmapx.androidauto

import androidx.car.app.model.ListTemplate
import androidx.car.app.model.SearchTemplate
import androidx.car.app.navigation.model.MapWithContentTemplate
import androidx.car.app.testing.TestCarContext
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w1280dp-h720dp")
class CarCreditTest {
  private fun status(probe: JSONObject, fits: Boolean = true) =
    JSONObject(probe.toString())
      .put("type", "car-credit-status")
      .put("creditRevision", 1)
      .put("fits", fits)

  @Test
  fun aFreshProbeOwnsOneDocumentPlanSelectionAndViewport() {
    val gate = CarCreditGate()
    val probe = gate.probe(1, 1, "plan", 0)
    for (field in listOf("planId", "documentGeneration", "probeId", "selected", "viewportRevision", "fits", "creditRevision")) {
      assertFalse(gate.receive(status(probe).put(field, "2")))
    }
    assertFalse(gate.receive(status(probe).put("extra", "x")))
    assertTrue(gate.receive(status(probe)))
    assertTrue(gate.eligible("plan", 0))
    assertFalse(gate.eligible("plan", 1))
    val start = gate.probe(1, 1, "plan", 0)
    assertFalse(gate.receive(status(probe)))
    assertTrue(gate.receive(status(start)))
    val token = requireNotNull(gate.token)
    assertTrue(gate.receive(status(start, false)))
    assertFalse(gate.receive(status(start)))
    assertNull(gate.token)
    gate.probe(1, 1, "plan", 1)
    val back = gate.probe(1, 1, "plan", 0)
    assertFalse(gate.receive(status(start)))
    assertTrue(gate.receive(status(back)))
    assertNotEquals(token, gate.token)
    gate.probe(1, 2, "plan", 0)
    assertFalse(gate.receive(status(back)))
    val next = gate.probe(2, 1, "other", 0)
    gate.reset()
    assertFalse(gate.receive(status(next)))
    assertNull(gate.token)
  }

  @Test
  fun rowCreditsStayInTheTemplateAndOversizeRowsHaveNoAction() {
    val context = TestCarContext.createCarContext(org.robolectric.RuntimeEnvironment.getApplication())
    val place = JSONObject().put("label", "Berlin").put("id","d")
    val rows = JSONArray()
      .put(JSONObject().put("destination", place).put("credit", "© Source"))
      .put(JSONObject().put("destination", place).put("credit", "Long ".repeat(120)))
      .put(JSONObject().put("destination", place))
    CarState.result = JSONObject().put("results", rows)
    try {
      val search = DestinationsScreen(context, true).onGetTemplate() as SearchTemplate
      val items = requireNotNull(search.itemList).items.map { it as androidx.car.app.model.Row }
      assertEquals("Berlin", items.first().title.toString())
      assertEquals("© Source", items.first().texts.single().toString())
      assertNotNull(items.first().onClickDelegate)
      assertNull(items[1].onClickDelegate)
      assertNull(items[2].onClickDelegate)

      val routes = JSONArray()
        .put(JSONObject().put("index", 0).put("credit", JSONObject.NULL))
        .put(JSONObject().put("index", 1).put("credit", "© Source").put("durationSeconds", 3))
      val preview = PreviewScreen(context, routes, "p").onGetTemplate() as MapWithContentTemplate
      val routeItems = requireNotNull((preview.contentTemplate as ListTemplate).singleList).items
      assertNull((routeItems[0] as androidx.car.app.model.Row).onClickDelegate)
      val available = routeItems[1] as androidx.car.app.model.Row
      assertNotNull(available.onClickDelegate)
      assertEquals("© Source", available.texts.single().toString())
      assertTrue(preview.actionStrip?.actions.isNullOrEmpty())
    } finally {
      CarState.result = JSONObject()
    }
  }

  @Test
  fun capabilityIsDocumentScopedAndMalformedOrDisconnectedReplacementsClearReplay() {
    val preview = """{"v":1,"type":"car-preview","planId":"p","selected":0,"routes":[{"coordinates":[[1,2],[3,4]],"contributors":[]}]}"""
    CarState.connected = true
    try {
      CarState.planId = "p"
      CarState.replacePreview(preview)
      assertEquals(CarState.CLEAR_PREVIEW, CarState.previewFor(false))
      assertEquals(preview, CarState.previewFor(true))
      val decision = CarState.credits.probe(1,1,"p",0)
      assertTrue(CarState.credits.receive(status(decision)))
      assertTrue(runCatching { CarState.replacePreview("{") }.isFailure)
      assertEquals(CarState.CLEAR_PREVIEW, CarState.previewFor(true))
      assertFalse(CarState.credits.eligible("p",0))
      CarState.replacePreview(preview)
      CarState.connected = false
      assertEquals(CarState.CLEAR_PREVIEW, CarState.previewFor(true))
    } finally { CarState.connected = false }
  }

  @Test
  fun timedOutOrReplacedProbesCannotCompleteNewRequests() {
    val gate = CarCreditGate()
    val replies = mutableListOf<String?>()
    val first = gate.probe(1,1,"p",0){replies.add(it)}
    assertTrue(gate.expire(first))
    assertFalse(gate.receive(status(first)))
    assertEquals(listOf<String?>(null), replies)
    val next = gate.probe(1,1,"p",0){replies.add(it)}
    assertFalse(gate.expire(first))
    assertTrue(gate.receive(status(next)))
    assertNotNull(replies.last())
    assertFalse(gate.receive(status(next)))
    assertTrue(gate.receive(status(next,false)))
    assertTrue(gate.remeasure(JSONObject(next.toString()).put("type","car-credit-changed").put("creditRevision",2)))
    assertFalse(gate.receive(status(next)))
  }

  @Test
  @Config(qualifiers = "w800dp-h480dp")
  fun nativeRouteCreditFitsTwoLinesBesideTheMap() {
    val context = TestCarContext.createCarContext(org.robolectric.RuntimeEnvironment.getApplication())
    val credit = "Valhalla · © OpenStreetMap | openstreetmap.org/copyright"
    val routes = JSONArray().put(JSONObject().put("index",0).put("durationSeconds",3).put("credit",credit))
    val preview = PreviewScreen(context, routes, "p").onGetTemplate() as MapWithContentTemplate
    val items = requireNotNull((preview.contentTemplate as ListTemplate).singleList).items
    val route = items.single() as androidx.car.app.model.Row
    assertNotNull(route.onClickDelegate)
    assertEquals(credit.split(" | "),route.texts.map { it.toString() })
  }

  @Test
  @Config(qualifiers = "w2048dp-h720dp")
  fun capturedOsmAndValhallaWordingFitsTheWideTemplate() {
    val context = TestCarContext.createCarContext(org.robolectric.RuntimeEnvironment.getApplication())
    val osm = "© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)"
    val engine = "Routing: Valhalla (https://github.com/valhalla/valhalla),"
    val routes = JSONArray().put(JSONObject().put("index",0).put("durationSeconds",3).put("credit","$engine $osm"))
    val preview = PreviewScreen(context, routes, "p").onGetTemplate() as MapWithContentTemplate
    val items = requireNotNull((preview.contentTemplate as ListTemplate).singleList).items
    val route = items.single() as androidx.car.app.model.Row
    assertNotNull(route.onClickDelegate)
    assertTrue(route.title.toString().contains(engine))
    assertEquals(osm,route.texts.single().toString())
  }
}
