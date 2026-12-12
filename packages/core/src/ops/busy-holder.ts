import z from "zod/v4";

export const busyHolderSchema = z.strictObject({
  target: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  executor: z.string().regex(/^[a-z-]{1,32}$/),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  ownerKind: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  state: z.string().regex(/^[a-z_]{1,32}$/),
});

const BUSY_HOLDER_MESSAGE =
  /^Target (\S+) is busy: held by (\S+) operation (\S+) \((\S+), (\S+)\)\. See `openmapx control status`\.$/;

export function parseBusyHolder(message: unknown) {
  if (typeof message !== "string" || message.length > 512) return undefined;
  const match = BUSY_HOLDER_MESSAGE.exec(message);
  if (!match) return undefined;
  const [, target, executor, operationKey, ownerKind, state] = match;
  return busyHolderSchema.safeParse({ target, executor, operationKey, ownerKind, state }).data;
}
