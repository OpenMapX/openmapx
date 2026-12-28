import type { WriteLiveTrafficDeps, WriteLiveTrafficResult } from "./write-live.js";

export type LiveWriterPayload = Omit<WriteLiveTrafficDeps, "logger" | "graphDataKey">;

export type LiveWriterRequest =
  | {
      id: number;
      deps: LiveWriterPayload;
      cacheGraphDataKey?: string;
      reuseGraphDataKey?: undefined;
    }
  | {
      id: number;
      deps: Omit<LiveWriterPayload, "waysToEdges" | "shortcuts">;
      reuseGraphDataKey: string;
      cacheGraphDataKey?: undefined;
    };

export type LiveWriterResponse =
  | { id: number; type: "result"; result: WriteLiveTrafficResult }
  | { id: number; type: "error"; error: { name: string; message: string; code?: string } }
  | { id: number; type: "warning"; message: string; extra?: Record<string, unknown> };
