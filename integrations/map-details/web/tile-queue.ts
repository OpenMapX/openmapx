type Bytes = Uint8Array | null;

interface Consumer {
  lane: boolean;
  resolve(bytes: Bytes): void;
  reject(error: unknown): void;
}

interface Tile {
  url: string;
  consumers: Set<Consumer>;
  controller?: AbortController;
}

// Reserve one slot for navigation even while filling a whole view of objects.
const MAX_ACTIVE = 6;

/** Share the actual download, including reading its body, across independent requests. */
export class TileQueue {
  private readonly pending = new Map<string, Tile>();
  private readonly queued = new Set<Tile>();
  private readonly lanes = new Set<Tile>();
  private active = 0;

  constructor(private readonly fetchImpl: typeof fetch) {}

  async read(url: string, signal: AbortSignal, lane: boolean): Promise<Bytes> {
    signal.throwIfAborted();
    const tile: Tile = this.pending.get(url) ?? { url, consumers: new Set<Consumer>() };
    this.pending.set(url, tile);
    const cancel = () => {
      tile.consumers.delete(consumer);
      consumer.reject(signal.reason);
      if (tile.consumers.size === 0) {
        if (this.pending.get(url) === tile) this.pending.delete(url);
        this.queued.delete(tile);
        this.lanes.delete(tile);
        tile.controller?.abort();
      } else if (lane && ![...tile.consumers].some((other) => other.lane)) {
        this.lanes.delete(tile);
      }
    };
    let consumer: Consumer;
    try {
      return await new Promise<Bytes>((resolve, reject) => {
        consumer = { resolve, reject, lane };
        tile.consumers.add(consumer);
        signal.addEventListener("abort", cancel, { once: true });
        if (!tile.controller) {
          this.queued.add(tile);
          if (lane) this.lanes.add(tile);
          this.pump();
        }
      });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private pump(): void {
    while (this.active < MAX_ACTIVE) {
      const tile =
        this.lanes.values().next().value ??
        (this.active < MAX_ACTIVE - 1 ? this.queued.values().next().value : undefined);
      if (!tile) return;
      this.queued.delete(tile);
      this.lanes.delete(tile);
      this.active++;
      tile.controller = new AbortController();
      void this.download(tile, tile.controller.signal);
    }
  }

  private async download(tile: Tile, signal: AbortSignal): Promise<void> {
    try {
      const response = await this.fetchImpl(tile.url, { signal });
      let bytes: Bytes = null;
      if (signal.aborted || !response.ok || response.status === 204) {
        // Receiving headers alone leaves the download consuming a slot.
        await response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
        if (!response.ok && response.status !== 404)
          throw new Error(`Tile request failed with ${response.status}`);
      } else {
        bytes = new Uint8Array(await response.arrayBuffer());
      }
      for (const consumer of tile.consumers) consumer.resolve(bytes);
    } catch (error) {
      for (const consumer of tile.consumers) consumer.reject(error);
    } finally {
      if (this.pending.get(tile.url) === tile) this.pending.delete(tile.url);
      this.active--;
      this.pump();
    }
  }
}
