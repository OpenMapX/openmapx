import type { ParkedLocation } from "@openmapx/core";
import { create } from "zustand";

/** The vehicle a new pin is for, and the pin the person saw it replace. */
export interface VehicleChoice {
  vehicleId: string | null;
  replacing: ParkedLocation | null;
}

/** The open question which vehicle is parked, answered with null when it is cancelled. */
export const useVehicleChoice = create<{
  answer: ((choice: VehicleChoice | null) => void) | null;
}>(() => ({ answer: null }));

/** Asks in `ParkedVehicleChoice`, which outlives the menu or card a pin is saved from. */
export function askForVehicle(): Promise<VehicleChoice | null> {
  useVehicleChoice.getState().answer?.(null);
  return new Promise((resolve) =>
    useVehicleChoice.setState({
      answer: (choice) => {
        useVehicleChoice.setState({ answer: null });
        resolve(choice);
      },
    }),
  );
}
