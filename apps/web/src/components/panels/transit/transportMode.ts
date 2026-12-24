import type { SvgIconComponent } from "@mui/icons-material";
import CommuteIcon from "@mui/icons-material/Commute";
import DirectionsBoatIcon from "@mui/icons-material/DirectionsBoat";
import DirectionsBusIcon from "@mui/icons-material/DirectionsBus";
import SubwayIcon from "@mui/icons-material/Subway";
import TrainIcon from "@mui/icons-material/Train";
import TramIcon from "@mui/icons-material/Tram";
import type { TransportMode } from "@openmapx/mobility-core/transit";

const modes: Partial<Record<TransportMode, { Icon: SvgIconComponent; labelKey: string }>> = {
  rail: { Icon: TrainIcon, labelKey: "trains" },
  subway: { Icon: SubwayIcon, labelKey: "subway" },
  tram: { Icon: TramIcon, labelKey: "trams" },
  bus: { Icon: DirectionsBusIcon, labelKey: "buses" },
  ferry: { Icon: DirectionsBoatIcon, labelKey: "ferries" },
  gondola: { Icon: CommuteIcon, labelKey: "gondola" },
  funicular: { Icon: CommuteIcon, labelKey: "funicular" },
  cable_car: { Icon: CommuteIcon, labelKey: "cableCar" },
  monorail: { Icon: TrainIcon, labelKey: "monorail" },
};

export function transportMode(mode: TransportMode) {
  return modes[mode] ?? { Icon: CommuteIcon, labelKey: "otherModes" };
}
