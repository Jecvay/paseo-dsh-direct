import { createHash } from "node:crypto";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import type { DshConfigured } from "./dsh-config.js";
import { resolveDshLaunch } from "./bridge-client.js";
import { resolveDshHome } from "./dsh-home.js";

/** The installation and profile a settings RPC targets, without launch credentials. */
export interface SettingsTarget {
  configured: DshConfigured;
  launch?: ProviderLaunch;
}

/** Bind a settings draft to its effective command, arguments, profile and DSH home. */
export function settingsTargetKey({ configured, launch }: SettingsTarget): string {
  const command = resolveDshLaunch(configured.executable, launch);
  return createHash("sha256").update(JSON.stringify([
    command,
    configured.profile ?? DEFAULT_PROFILE,
    resolveDshHome(launch?.env ?? process.env),
  ])).digest("hex");
}
