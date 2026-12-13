/**
 * Whether a host update, including its planning and backup, holds its
 * release root: an attempt it launches may replace the agent and the services
 * it runs, so the agent admits only recovery reads meanwhile. A root whose
 * children are all settled only awaits its release; its lease keeps every
 * service, so what conflicts with it is refused by the lease store.
 */
export function releaseRootHeld(leases: {
  list(): readonly { ownerKind: string; children?: readonly { state: string }[] }[];
}): boolean {
  return leases
    .list()
    .some(
      (lease) =>
        (lease.ownerKind === "release.apply" ||
          lease.ownerKind === "release.finish" ||
          lease.ownerKind === "release.revert") &&
        (!lease.children?.length || lease.children.some((child) => child.state !== "settled")),
    );
}
