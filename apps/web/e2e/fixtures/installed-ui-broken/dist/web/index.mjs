// A hand-written installed bundle whose map layer throws while rendering, so
// the journey can show that the slot's boundary keeps the map and the other
// integrations' slots running.
function BrokenLayer() {
  throw new Error("the broken fixture layer throws while rendering");
}

export default { mapLayer: BrokenLayer };
