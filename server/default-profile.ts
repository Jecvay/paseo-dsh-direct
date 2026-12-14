import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_PROFILE, LEGACY_PROFILE } from "../shared/profile.js";
import { dshProfilePath } from "./dsh-home.js";

/** Bundles the official DSH web template declares; every profile this plugin creates is built from it. */
const WEB_TEMPLATE_BUNDLES = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] as const;
/**
 * Bundles another Paseo-to-DSH adapter adds to the generic `paseo` profile.
 * Seeing one means that profile belongs to a composition this plugin must not
 * launch: both bridges would mount in one DSH process.
 */
const FOREIGN_BRIDGE_BUNDLES = ["dsh-paseo-bridge", "@deepseek-ai/dsh-paseo"] as const;

/**
 * The profile a bridge uses when neither the plugin's profile environment
 * variable (`PASEO_DSH_DIRECT_PROFILE`, or the earlier `PASEO_DSH_PROFILE`)
 * nor the settings screen names one.
 *
 * The plugin's own name wins as soon as that profile exists. Earlier releases
 * created `paseo`; that name stays in use only while the profile carries the
 * web template's bundles and no other adapter's bridge bundle. The check keeps
 * an upgrading user's model routes, default model, permission presets and
 * subagent selection without moving or copying files. Nothing here writes to
 * either profile.
 *
 * `warn` receives one line per ignored profile, so a user whose old profile
 * was not adopted can see why instead of finding an empty model list.
 */
export async function resolveDefaultProfile(
  env: Readonly<Record<string, string | undefined>> = process.env,
  warn?: (line: string) => void,
): Promise<string> {
  if (isManifest(await readManifest(dshProfilePath(env, DEFAULT_PROFILE)))) return DEFAULT_PROFILE;
  const legacy = dshProfilePath(env, LEGACY_PROFILE);
  const legacyManifest = await readManifest(legacy);
  if (isManifest(legacyManifest) && isWebTemplateProfile(legacyManifest)) return LEGACY_PROFILE;
  if (await isDirectory(legacy)) {
    warnOnce(
      warn,
      legacy,
      `[paseo-dsh-direct] found the DSH profile "${LEGACY_PROFILE}" at ${legacy} but it is not a web-template profile ` +
        `(unreadable manifest, another adapter's bridge bundle, or missing web-template bundles); using "${DEFAULT_PROFILE}" instead. ` +
        `Move the model routes you need to that profile's cordis.patch.yml; pointing the plugin at it explicitly skips this check and can mount two bridges.`,
    );
  }
  return DEFAULT_PROFILE;
}

const warned = new Set<string>();

function warnOnce(warn: ((line: string) => void) | undefined, directory: string, line: string): void {
  if (!warn || warned.has(directory)) return;
  warned.add(directory);
  warn(line);
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

async function readManifest(directory: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function isManifest(manifest: unknown): manifest is Record<string, unknown> {
  return manifest !== null && typeof manifest === "object" && !Array.isArray(manifest);
}

function isWebTemplateProfile(manifest: Record<string, unknown>): boolean {
  const bundles = (manifest.dsh as { profile?: { bundles?: unknown } } | undefined)?.profile?.bundles;
  if (!Array.isArray(bundles)) return false;
  if (!WEB_TEMPLATE_BUNDLES.every((bundle) => bundles.includes(bundle))) return false;
  return !FOREIGN_BRIDGE_BUNDLES.some((bundle) => bundles.includes(bundle));
}
