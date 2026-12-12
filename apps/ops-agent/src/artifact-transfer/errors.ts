export class ArtifactTransferError extends Error {
  constructor(
    readonly statusCode: 404 | 409 | 410 | 413 | 415 | 422 | 429 | 503 | 507,
    message: string,
  ) {
    super(message);
    this.name = "ArtifactTransferError";
  }
}

export function failed(
  status: ConstructorParameters<typeof ArtifactTransferError>[0],
  message: string,
): never {
  throw new ArtifactTransferError(status, message);
}

export function absent(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
