/**
 * The most configuration fields one service may have: its settings and the two
 * the platform adds (`OPENMAPX_MEMORY_MIB`, `OPENMAPX_CPU_LIMIT`). Every bound on
 * the configuration path that counts one service's keys uses this value; byte
 * limits bound each record as a whole. Import-free, so browser contracts can
 * share it.
 */
export const MAX_CONFIGURATION_FIELDS_PER_SERVICE = 512;

/** The settings the platform adds to every service's configuration fields. */
export const PLATFORM_CONFIGURATION_FIELDS = ["OPENMAPX_MEMORY_MIB", "OPENMAPX_CPU_LIMIT"] as const;
