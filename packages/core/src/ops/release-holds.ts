/**
 * What `release.status` reports as held: finish or revert roots the agent
 * cannot settle, and services the PostgreSQL major guard keeps at an earlier
 * image. The admin status response declares the same shapes from here.
 */
import z from "zod/v4";

/** Why the agent keeps a finish or revert root held rather than settling it. */
export const RELEASE_ROOT_HOLD_REASONS = [
  /** The update's attempt files cannot be read. */
  "attempts_unreadable",
  /** The root's own execution row cannot be read. */
  "row_unreadable",
  /** The update's maintenance record, which its owed data links are recorded on, cannot be read. */
  "maintenance_unreadable",
] as const;
export const releaseRootHoldSchema = z.strictObject({
  leaseId: z.uuid(),
  reason: z.enum(RELEASE_ROOT_HOLD_REASONS),
  since: z.string().datetime({ offset: true }),
});
export type ReleaseRootHold = z.infer<typeof releaseRootHoldSchema>;
export type ReleaseRootHoldReason = ReleaseRootHold["reason"];

/**
 * A service the PostgreSQL major guard holds at the image the generation
 * before it pinned: its volume holds a cluster of other majors than the
 * candidate image's.
 */
export const engineHoldSchema = z.strictObject({
  serviceId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/),
  imageMajor: z.number().int().positive(),
  foundMajors: z.array(z.number().int().positive()).max(16),
  /** An image reference, `repository[:tag][@sha256:digest]`. */
  heldImage: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/),
});
export type EngineHold = z.infer<typeof engineHoldSchema>;
