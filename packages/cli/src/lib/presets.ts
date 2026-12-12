import { services } from "@openmapx/core/server";
export const { PRESETS, expandPresets, UnknownPresetError } = services;
export type PresetName = services.PresetName;
export type UnknownPresetError = services.UnknownPresetError;

export const PRESET_HELP = `Comma/space-separated preset names (${Object.keys(PRESETS).join(", ")})`;
