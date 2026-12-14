import { homedir } from "node:os";
import path from "node:path";
import { DSH_HOME_ENV } from "./plugin-env.js";

/** The DSH home, resolved the same way as `@deepseek-ai/dsh-home-paths`. */
export function resolveDshHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env[DSH_HOME_ENV];
  const home = configured !== undefined && configured.trim().length > 0 ? configured : path.join(homedir(), ".dsh");
  if (home === "~") return homedir();
  if (home.startsWith("~/") || home.startsWith("~\\")) return path.resolve(homedir(), home.slice(2));
  return path.resolve(home);
}

/** The directory of one DSH profile under the resolved home. */
export function dshProfilePath(
  env: Readonly<Record<string, string | undefined>>,
  profile: string,
): string {
  return path.join(resolveDshHome(env), "profiles", profile);
}
