import { z } from "zod";

const boundedId = z.string().min(1).max(128);

/** The link of a shared trip, and whose it is. The key that writes its progress stays with the session. */
export const sharedLinkSchema = z.object({
  token: boundedId,
  ownerId: boundedId,
  /** The people with the link hear nothing more until the app or the server is updated. */
  updateRequired: z.literal(true).optional(),
});

export type SharedLink = z.infer<typeof sharedLinkSchema>;
