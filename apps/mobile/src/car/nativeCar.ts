import { requireOptionalNativeModule } from "expo";
export interface NativeCar {
  result(json: string): Promise<void>;
  /** A fresh renderer probe. Only this live native token can authorize a car start. */
  requestCredits(planId: string, index: number): Promise<string | null>;
  creditsCurrent(token: string): boolean;
  startEligible(): Promise<boolean>;
  isConnected(): Promise<boolean>;
  destinations(json: string): Promise<void>;
  runtimeReady(): Promise<void>;
  configure(origin: string, locale: "en" | "de", units: "metric" | "imperial"): Promise<void>;
  publish(json: string): Promise<void>;
  preview(json: string): Promise<void>;
  acknowledge(command: string): Promise<void>;
  detach(): Promise<void>;
  attach(): Promise<void>;
  /** `stop:` names the trip that the car showed; a bare `stop` gives up a planned one. */
  addListener(
    event: "onCommand",
    listener: (event: { command: string }) => void,
  ): { remove(): void };
}
export function nativeCar(): NativeCar | null {
  return requireOptionalNativeModule<NativeCar>("OpenMapXAndroidAuto");
}
