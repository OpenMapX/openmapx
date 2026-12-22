import {
  getPlaceResolver,
  listPlaceResolverSchemes,
  type PlaceResolver,
} from "@openmapx/place-ids";

// Key by the registered function, not by scheme. Staging and rolling back a
// reload then keep the same owner as the resolver that actually serves the ID.
const owners = new WeakMap<PlaceResolver, string>();

export function ownedPlaceResolver(owner: string, resolver: PlaceResolver) {
  // Two generations may reuse the same underlying function. Only a
  // committed registration may change the live permission check.
  const registered: PlaceResolver = (value, context) => resolver(value, context);
  owners.set(registered, owner);
  return registered;
}

export function activePlaceResolverOwners() {
  const active = new Map<string, string>();
  for (const scheme of listPlaceResolverSchemes()) {
    const resolver = getPlaceResolver(scheme);
    const owner = resolver && owners.get(resolver);
    if (owner) active.set(scheme, owner);
  }
  return active;
}
