import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { JOBS_PILL_ICON } from "../shared/background-jobs.js";
import { SETTINGS_SCREEN_ICON } from "../shared/settings.js";

// Copied from the names Paseo accepts: exports of `lucide-react-native`, matched by exact
// PascalCase name (packages/app/src/plugins/icons.ts, `findLucideIcon` in getpaseo/paseo).
// Keep only names present in Paseo 0.11.0 and later.
const PASEO_ICON_ALLOWLIST = ["Settings", "Terminal", "File", "CircleDot"];

function clientSourceFiles(): string[] {
  const root = path.resolve(import.meta.dirname, "..");
  const clientDir = path.join(root, "client");
  const files = [path.join(root, "index.client.tsx")];
  for (const entry of readdirSync(clientDir)) {
    if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".test.ts")) {
      files.push(path.join(clientDir, entry));
    }
  }
  return files;
}

describe("client icons", () => {
  it("uses a Lucide name Paseo accepts for the settings screen and jobs pill", () => {
    assert.ok(PASEO_ICON_ALLOWLIST.includes(SETTINGS_SCREEN_ICON));
    assert.ok(PASEO_ICON_ALLOWLIST.includes(JOBS_PILL_ICON));
  });

  it("passes no inline icon string from index.client.tsx or client/*", () => {
    for (const file of clientSourceFiles()) {
      const source = readFileSync(file, "utf8");
      assert.doesNotMatch(source, /\bicon:\s*["'`]/, `unexpected inline icon in ${path.basename(file)}`);
    }
  });
});
