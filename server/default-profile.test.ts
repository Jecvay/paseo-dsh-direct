import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PROFILE, LEGACY_PROFILE } from "../shared/profile.js";
import { resolveDefaultProfile } from "./default-profile.js";

async function home(): Promise<{ dir: string; env: { DSH_HOME: string } }> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-dsh-default-profile-"));
  return { dir, env: { DSH_HOME: dir } };
}

async function profile(dir: string, name: string, bundles: unknown): Promise<void> {
  const target = path.join(dir, "profiles", name);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "package.json"), JSON.stringify({ name: `dsh-profile-${name}`, dsh: { profile: { bundles } } }));
}

const WEB_BUNDLES = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"];

test("uses the plugin's own profile on a fresh DSH home", async () => {
  const { dir, env } = await home();
  try {
    assert.equal(await resolveDefaultProfile(env), DEFAULT_PROFILE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps using the web-template paseo profile earlier releases created", async () => {
  const { dir, env } = await home();
  try {
    await profile(dir, LEGACY_PROFILE, WEB_BUNDLES);
    assert.equal(await resolveDefaultProfile(env), LEGACY_PROFILE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps the legacy profile after the user added another bundle", async () => {
  const { dir, env } = await home();
  try {
    await profile(dir, LEGACY_PROFILE, [...WEB_BUNDLES, "some-theme"]);
    assert.equal(await resolveDefaultProfile(env), LEGACY_PROFILE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prefers the plugin's own profile once it has a manifest, whatever its bundles", async () => {
  const { dir, env } = await home();
  try {
    await profile(dir, LEGACY_PROFILE, WEB_BUNDLES);
    await profile(dir, DEFAULT_PROFILE, ["custom"]);
    assert.equal(await resolveDefaultProfile(env), DEFAULT_PROFILE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not let a partial own directory shadow a working legacy profile", async () => {
  const { dir, env } = await home();
  try {
    await profile(dir, LEGACY_PROFILE, WEB_BUNDLES);
    await mkdir(path.join(dir, "profiles", DEFAULT_PROFILE), { recursive: true });
    assert.equal(await resolveDefaultProfile(env), LEGACY_PROFILE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const foreign of ["dsh-paseo-bridge", "@deepseek-ai/dsh-paseo"]) {
  test(`does not adopt a web-template paseo profile carrying ${foreign}`, async () => {
    const { dir, env } = await home();
    try {
      await profile(dir, LEGACY_PROFILE, [...WEB_BUNDLES, foreign]);
      assert.equal(await resolveDefaultProfile(env), DEFAULT_PROFILE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("warns once when an existing paseo profile is not adopted", async () => {
  const { dir, env } = await home();
  const lines: string[] = [];
  const record = (line: string) => { lines.push(line); };
  try {
    await profile(dir, LEGACY_PROFILE, [...WEB_BUNDLES, "dsh-paseo-bridge"]);
    assert.equal(await resolveDefaultProfile(env, record), DEFAULT_PROFILE);
    assert.equal(await resolveDefaultProfile(env, record), DEFAULT_PROFILE);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, new RegExp(`${LEGACY_PROFILE}.*${DEFAULT_PROFILE}`));
    assert.ok(lines[0]!.includes(path.join(dir, "profiles", LEGACY_PROFILE)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not adopt a paseo directory without a readable manifest", async () => {
  const { dir, env } = await home();
  const lines: string[] = [];
  try {
    await mkdir(path.join(dir, "profiles", LEGACY_PROFILE), { recursive: true });
    assert.equal(await resolveDefaultProfile(env, (line) => lines.push(line)), DEFAULT_PROFILE);
    await writeFile(path.join(dir, "profiles", LEGACY_PROFILE, "package.json"), "{not json");
    assert.equal(await resolveDefaultProfile(env, (line) => lines.push(line)), DEFAULT_PROFILE);
    assert.equal(lines.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
