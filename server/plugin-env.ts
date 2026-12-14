/**
 * The plugin-owned profile override. Its name carries the plugin ID, so a
 * Paseo-to-DSH adapter installed beside this one cannot select this plugin's
 * profile through the same variable.
 */
export const PROFILE_ENV = "PASEO_DSH_DIRECT_PROFILE";

/**
 * The generic profile override earlier releases documented. It stays in the
 * precedence chain so existing daemon environments keep selecting the same
 * profile; the plugin-owned name wins when both are set.
 */
export const LEGACY_PROFILE_ENV = "PASEO_DSH_PROFILE";

/** The executable override, kept under its original name for existing installs. */
export const EXECUTABLE_ENV = "PASEO_DSH_EXECUTABLE";

/** DSH's own home variable; the plugin reads it but does not own its name. */
export const DSH_HOME_ENV = "DSH_HOME";

/** Variables the plugin resolves itself; a session's `config.env` must not move the profile or DSH home. */
export const PLUGIN_OWNED_ENV: ReadonlySet<string> = new Set([
  DSH_HOME_ENV,
  EXECUTABLE_ENV,
  PROFILE_ENV,
  LEGACY_PROFILE_ENV,
]);

const nonBlank = (value: string | undefined): string | undefined => value?.trim() || undefined;

/** The profile named by the plugin-owned variable, else by the legacy name; blank counts as unset. */
export function profileFromEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return nonBlank(env[PROFILE_ENV]) ?? nonBlank(env[LEGACY_PROFILE_ENV]);
}
