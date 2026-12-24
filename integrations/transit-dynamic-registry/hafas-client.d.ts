declare module "hafas-client" {
  export interface HafasProfile {
    endpoint?: string;
    auth?: unknown;
    client?: unknown;
    ver?: string;
    ext?: unknown;
    salt?: unknown;
    micMacSalt?: unknown;
    timezone?: string;
    defaultLanguage?: string;
    locale?: string;
    products?: Array<{
      id: string;
      mode: string;
      bitmasks: number[];
      name: string;
      short: string;
      default: boolean;
    }>;
    trip?: boolean;
    radar?: boolean;
    formatStation?: (id: string) => { type: string; lid: string };
  }

  export interface HafasLocationInput {
    type: "location";
    address?: string;
    latitude: number;
    longitude: number;
  }

  export interface HafasClient {
    nearby(
      location: HafasLocationInput,
      options?: { results?: number; distance?: number },
    ): Promise<unknown>;
    stop(id: string): Promise<unknown>;
    departures(
      id: string,
      options?: { duration?: number; results?: number; remarks?: boolean },
    ): Promise<unknown>;
    arrivals(
      id: string,
      options?: { duration?: number; results?: number; remarks?: boolean },
    ): Promise<unknown>;
    locations(
      query: string,
      options?: { results?: number; stops?: boolean; addresses?: boolean; poi?: boolean },
    ): Promise<unknown>;
    remarks(): Promise<unknown>;
    trip(id: string, options?: { stopovers?: boolean; remarks?: boolean }): Promise<unknown>;
    radar(
      bbox: { north: number; west: number; south: number; east: number },
      options?: { results?: number; duration?: number; frames?: number },
    ): Promise<unknown>;
    journeys(
      from: HafasLocationInput,
      to: HafasLocationInput,
      options?: {
        arrival?: Date;
        departure?: Date;
        results?: number;
        stopovers?: boolean;
        polylines?: boolean;
        remarks?: boolean;
      },
    ): Promise<unknown>;
  }

  export function createClient(profile: HafasProfile, userAgent: string): HafasClient;
}
