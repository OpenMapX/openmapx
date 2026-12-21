import type { PlacePhoto } from "@openmapx/core";

// The host binds a result to the integration that actually returned it, then
// checks that binding again on every response, including Redis hits.
type Projection = (photo: PlacePhoto, owner?: string) => PlacePhoto | null;
let project: Projection | undefined;
export function installPhotoProjection(projection: Projection) {
  project = projection;
}

export function projectPhotos(photos: PlacePhoto[], owner?: string): PlacePhoto[] {
  const projection = project;
  if (!projection) return photos;
  return photos.flatMap((photo) => projection(photo, owner) ?? []);
}
