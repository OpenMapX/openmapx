import { z } from "zod";

/** What the traveller chose for guidance. Changed during a trip by `settings.update`. */
export const groundNavigationSettingsSchema = z.object({
  voiceEnabled: z.boolean(),
  keepScreenOn: z.boolean(),
  voiceTiming: z.enum(["early", "normal", "late"]),
  /** Warn of speed cameras, where the country allows it. */
  speedCameraAlerts: z.boolean(),
  /** Warn of incidents, roadworks and closures ahead. */
  incidentAlerts: z.boolean(),
  /** Leave the route when the road ahead is closed after the trip began. */
  avoidIncidents: z.boolean(),
  /** Offer a faster route when the traffic changes. */
  fasterRoutes: z.boolean(),
  /** Take that offer after a countdown. */
  autoSwitchFasterRoutes: z.boolean(),
});

export type GroundNavigationSettings = z.infer<typeof groundNavigationSettingsSchema>;
