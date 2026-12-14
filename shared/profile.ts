/**
 * The profile this plugin creates and uses when neither the plugin's profile
 * environment variable (`PASEO_DSH_DIRECT_PROFILE`, or the earlier
 * `PASEO_DSH_PROFILE`) nor the settings screen names one and no eligible
 * earlier `paseo` profile exists; see `server/default-profile.ts`.
 */
export const DEFAULT_PROFILE = "paseo-dsh-direct";

/**
 * The generic profile name earlier plugin releases created. It stays the
 * effective default while that profile exists and carries the official web
 * template's bundles, so upgrading users keep their model routes and presets.
 * See `server/default-profile.ts` for the full rule.
 */
export const LEGACY_PROFILE = "paseo";
