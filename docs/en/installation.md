# Install and use

## Requirements

- **Paseo:** `>=0.16.0` (newer host capabilities such as provider metrics on `0.17.2+` negotiate automatically).
- **DeepSeek Harness (`dsh`):** installed on the host running the Paseo daemon, matching the plugin's `major.minor` line (`0.4.x` plugin ↔ `dsh 0.4.*`). No other DSH add-on is required.
- **Node.js for npm-installed dsh:** `^24.22.3 || >=26.13.1` for dsh `0.4.0-rc.1`.

Install DSH with npm (`npm install -g @deepseek-ai/dsh@0.4.0-rc.1`, or in a separate directory pointed to by `PASEO_DSH_EXECUTABLE`). Users staying on dsh 0.3.x can pin `npm:paseo-dsh-direct@0.3.3`. See [Compatibility](compatibility.md) for the full version policy, tested Paseo/DSH combinations.

## Install from the Settings UI

In Paseo, go to **Settings → Plugins → Install Plugin** and paste one of these sources:

- `npm:paseo-dsh-direct` (recommended; follows npm `latest`)
- `jecvay/paseo-dsh-direct` ([official registry listing](https://paseo.sh/plugins/jecvay/paseo-dsh-direct); installs the exact reviewed version the listing pins)
- `https://github.com/Jecvay/paseo-dsh-direct`

See the root [README](../../README.md#install) for update commands, and [npm releases and dist-tags](compatibility.md#npm-releases-and-dist-tags) for how dist-tags map to DSH releases.

## Install from source

To install from a local checkout, or without going through the Settings UI:

```bash
git clone https://github.com/Jecvay/paseo-dsh-direct.git
cd paseo-dsh-direct
paseo plugin install "$PWD"
```

For an existing checkout, use `paseo plugin install /absolute/path/to/paseo-dsh-direct` directly; run `npm run build` first if you changed any source that enters the bridge bundle, or the version. Verify registration with:

```bash
paseo plugin ls
paseo provider models dsh-pi
```

The CLI also accepts a Git ref that the Settings UI field cannot:

```bash
paseo plugin install github:Jecvay/paseo-dsh-direct --ref <tag-or-commit>
```

If the Paseo daemon has plugin loading disabled, set `pluginsEnabled` to `true` in its `config.json`, then run `paseo daemon reload`. Preserve the other configuration fields.

## Start a conversation

Select **DeepSeek Harness** when creating a conversation. The provider ID is `dsh-pi`; the plugin ID is `paseo-dsh-direct`. Models and presets are read from the DSH profile the plugin runs.

Existing native DSH sessions are exposed through Paseo's **Import session** flow. Resuming a session keeps its native DSH session ID and history. A session held by another DSH client, such as a terminal UI, must be released there first.

The default DSH profile is `paseo-dsh-direct`. A fresh install creates it from DSH's official `web` template, at `~/.dsh/profiles/paseo-dsh-direct` (or under `$DSH_HOME` when set). An installation that already has the earlier `paseo` profile keeps using it while that profile still carries the `web` template's bundles and neither of the bridge bundles this plugin recognizes in other adapters (`dsh-paseo-bridge`, `@deepseek-ai/dsh-paseo`), so upgrading does not move or copy your settings. A `paseo` profile that fails those checks is left untouched: the plugin uses `paseo-dsh-direct` instead and writes one line to the daemon's stderr. Put model routes, the default model, and permission presets in the active profile's `cordis.patch.yml`; the file is a YAML list of DSH patch entries, for example `llm-pi-ai` for provider routes, `agent-default-model`, and `permission`.

To move an earlier `paseo` profile to the plugin's own name, run the commands where `DSH_HOME` matches the daemon (use `${DSH_HOME:-$HOME/.dsh}` when it is unset). If `$DSH_HOME/profiles/paseo-dsh-direct` does not exist, first run `dsh --profile paseo-dsh-direct --from-default-profile web --dump-config`; `--from-default-profile` replaces and empties an existing target profile, so never run it against a directory that is already in use. If the plugin already created that profile, skip this step. Then copy `$DSH_HOME/profiles/paseo/cordis.patch.yml` into the new profile if the old profile has one, and reinstall any DSH plugins you had added with `dsh plugin --profile paseo add` into `dsh plugin --profile paseo-dsh-direct add`. Keep the old directory until the new profile works; it is your rollback.

Through Paseo's native UI, the provider supports streamed text and reasoning, tool approvals, native plan review, tool-returned images, and user questions. It also supports subagent subsessions, native Agent Teams toggles, MCP server passthrough, slash commands, usage and turn metrics, cancellation, and persistent session recovery.

### Share model providers with other DSH profiles

In **Settings → Plugins**, open this plugin's settings and choose **Import from DSH Desktop → Preview**. Import requires Desktop and the Paseo daemon to use the same DSH home. The plugin previews `profiles/desktop/cordis.patch.yml` in that home. The selection starts empty. Select the providers or models you want, then confirm to merge them into the active profile's `llm-pi-ai` configuration.

Finish manual edits to DSH configuration files before importing. Text editors and scripts can write outside the DSH profile lock.

The preview shows the endpoint's origin, while import keeps its full path. Configure providers with credentials in the endpoint path manually.

If the active profile's configuration file is a symbolic link, edit the file it points to directly.

- Matching provider settings allow explicit model lists to merge by model ID. Replacing a conflicting model requires confirmation. If provider settings such as the endpoint differ, or only one side uses the built-in catalog, the preview reports that the provider cannot merge and keeps the existing provider. A new built-in catalog provider imports as a whole.
- The Desktop profile, credential store, default model, and permissions stay unchanged. The import reuses `apiKeyEnv` references, and the preview only shows credential availability. If a credential is missing, add it in DSH before using the imported models in Paseo.
- Source entries with dynamic expressions, literal credentials, request headers, or URLs with user information, a query, or a fragment are unavailable. The preview also reports home patch overrides, dynamic target configuration, and routes defined elsewhere in the active profile or home patch. [Server write rules](../server-architecture.md#从-dsh-desktop-导入模型)
- Reopen the preview if the source, target profile, or home patch changes. Paseo refreshes its model list separately after the write, so you can retry a failed refresh on its own. Import while sessions are idle because DSH may hot-reload the active profile. Comments inside its `llm-pi-ai` config block may be lost.

**Manual merge.** To use providers from another profile, merge its entries into the active profile:

1. Find the DSH home the Paseo daemon uses (`$DSH_HOME` in its environment, normally `~/.dsh`) and the profile it currently uses: `paseo-dsh-direct` by default, the earlier `paseo` profile if kept, or the profile named in the `Profile` setting or `PASEO_DSH_DIRECT_PROFILE`. If that profile does not exist yet, note that the plugin creates only its own default profile automatically: for a custom profile name, run `dsh --profile <profile> --from-default-profile web --dump-config` with the daemon's `DSH_HOME`; for a shipped profile such as `web`, run `dsh --profile web --dump-config` once to initialize it. Then merge the entries you need — usually the `llm-pi-ai` row with its `providers` mapping and the `agent-default-model` row — from the Desktop or other profile into the active profile's `cordis.patch.yml`, keeping entries already in that file. Do not overwrite the whole file, copy a profile directory or its `package.json`, or copy desktop/UI/CUA-only rows. A patch entry replaces that row's complete `config`; if the target already has `llm-pi-ai`, combine every needed provider into that one `providers` mapping.
2. Credentials saved from the Models screen live in `.credentials.yaml` under the DSH home and resolve from profiles in that same home without exporting them again. If Desktop and the Paseo daemon use different DSH homes, that file is not shared: save the keys in the daemon's home too or point both at the same home. An `apiKeyEnv` not stored in the file falls back to the environment (or `.env` in the DSH home) and must be visible to the Paseo daemon. DSH 0.4 no longer ships some earlier bundled models; remove stale entries if the profile reports a model error.
3. Editing the active profile may be hot-reloaded by DSH, including while a session is running, so edit while idle. Plugin settings, environment changes and Paseo provider configuration apply to new bridges; restart the daemon after changing environment variables or Paseo configuration. Confirm the models in Paseo or with `paseo provider models dsh-pi`. If the source profile had extra DSH plugins installed, add them to the active profile with `dsh plugin --profile <profile> add`.

Instead of copying, you can point the plugin's `Profile` setting or `PASEO_DSH_DIRECT_PROFILE` at another existing web-template profile. Do not use `desktop`: dsh reserves it for DSH Desktop and refuses to boot it. Profiles from other templates, such as `acp` or `headless`, do not provide the web-template rows this plugin disables and are rejected with an explanation. Do not point it at another Paseo-to-DSH adapter's profile.

## Settings and environment variables

Configure the plugin from its page under **Settings → Plugins** in Paseo (available across desktop, web, and mobile) or via daemon environment variables. An environment variable wins over the corresponding setting. Connection settings apply to newly started bridges; running sessions keep their existing `dsh`. Press **Save settings** in the **Agent Teams** section to save connection settings and the new-session Agent Teams default together.

| Variable | Effect |
|---|---|
| `PASEO_DSH_EXECUTABLE` | Selects the `dsh` executable; takes precedence over the settings screen and the Paseo setting below. |
| `PASEO_DSH_DIRECT_PROFILE` | Selects another existing web-template DSH profile; default: `paseo-dsh-direct` (an eligible `paseo` profile from an earlier version stays in use). Takes precedence over the settings screen. A profile named here is not created automatically; `desktop` and non-web templates are rejected. |
| `PASEO_DSH_PROFILE` | The earlier name for the same setting; still honored, and `PASEO_DSH_DIRECT_PROFILE` wins when both are set. |

The provider registers `command: ["dsh"]`, so Paseo's own provider configuration can override the executable and its environment without an environment variable:

```json
{ "agents": { "providers": { "dsh-pi": { "command": ["/opt/dsh/bin/dsh"], "env": { "DSH_HOME": "/srv/dsh" } } } } }
```

The executable is chosen in this order: `PASEO_DSH_EXECUTABLE`, then the settings screen (`Executable`), then `agents.providers.dsh-pi.command`, then `dsh` from `PATH`. Restart the Paseo daemon after changing environment variables or Paseo configuration.

On Windows, npm's `dsh.cmd` / `dsh.ps1` and the `dsh` that DSH Desktop registers both work. With only DSH Desktop installed, no separate `dsh` is needed: when `PATH` has no `dsh`, the plugin uses the `dsh` bundled in Desktop's default install. A `dsh` on `PATH` takes precedence over Desktop.

### Provider name

In plugin settings, enable **在 Provider 名称中显示插件作者** to show `DeepSeek Harness (Jecvay)` in the provider list and conversation switch prompt. The switch defaults to off and applies to the selected host. Paseo saves this name in its host provider configuration. A custom provider name configured by the host takes precedence and disables this switch.

### Startup timeout

The **Startup timeout** field under **Connection** sets how long to wait for the bridge to become ready after spawning `dsh`. It accepts whole seconds from `1` to `600`; leaving it blank uses the `15`-second default. It has no environment variable override and applies to every newly started bridge (session creation/recovery, model catalog and session history queries, and subagent settings reads/writes); running bridges keep their configuration.

Slow cold starts can exceed the default: one Windows 11 report measured `22`–`45` seconds before `bridge.ready` and attributed the delay to heavy `stat`/`open` activity, with each call taking `200`–`500` µs. On a machine like that, set `Startup timeout` to `120`–`300` seconds; the larger value applies to bridges opened after a connection is established. The first connection is still capped at `30` seconds by Paseo (see below), so a first launch slower than that can fail with Paseo's own timeout instead of the plugin's message. When the plugin's deadline fires first, the error names the setting, and `paseo provider diagnostic dsh-pi` reports the effective value (`15s (default)` or `<n>s (plugin setting)`) so you can confirm that a saved value is in use. Raising the timeout does not make DSH start faster; a bridge that is stuck for a non-timeout reason still fails, only later.

Paseo `0.16.0`, `0.21.2`, `0.22.4` and `0.23.2` impose an outer `30`-second timeout on establishing a Provider connection and on generic plugin RPC requests, so a larger bridge timeout does not guarantee that a model catalog query or subagent settings operation can wait that long. After a host request times out, the underlying task or settings save may still finish; check current state before retrying. The event path for opening a session after connecting (`session.open`) does not have an equivalent outer timer in those versions, and `600` seconds is only an input bound rather than a whole-operation guarantee.

Paseo stores connection settings per plugin ID (the installation record), under `plugin-settings/<plugin-id>/dsh.json`; the default installation uses `plugin-settings/paseo-dsh-direct/dsh.json`. Updating, reloading, disabling, or restarting the plugin keeps them. Paseo rejects installing a second source under an existing ID. To switch source, remove the existing installation first; removal deletes its settings. Note the `Startup timeout` you need before removing it, install the new source, then enter the value again. Installing under a new `--id` creates a separate installation with its own defaults and does not reuse the old value. Because removing the plugin is a Paseo lifecycle action, the plugin cannot migrate the deleted settings for you.

Creating the default profile (`60`s), checking startup configuration (`20`s), and the subsequent initialization request (`bridge.initialize`, `30`s) keep separate deadlines. Longer ready waits can also delay connection close.

### Agent Teams

DSH's native Agent Teams mode adds the shared task board and Team policy prompt to a session. When the active DSH profile mounts the Agent Teams service, the provider shows an **Agent Teams** toggle in the session settings. Switching it while the session is idle writes the session's native `team/mode` selection, and the toggle follows `team/mode` events from any source. Profiles without the service hide the toggle and omit `teamMode` when opening a new session; stored team-mode choices are ignored there, and a direct `session.configure` team-mode request is rejected by the bridge.

In the plugin settings page under **Agent Teams**, **Agent Teams for new sessions** offers three choices: **Follow DSH profile default** keeps the active profile's own `agent-team` default (`defaultEnabled` in the profile patch), **Enabled** turns Agent Teams on for new Paseo sessions, and **Disabled** turns it off. Press **Save settings** in the same section to apply the choice. The setting stays unset until you save a choice. Resumed sessions keep their persisted native selection, and each open session can still toggle Agent Teams individually while idle.

### Subagent models

In the **Subagents** section, select **Edit models** to open the model picker (a dialog on wide layouts, or a bottom sheet on narrow layouts). You can search by model name, ID, or provider, toggle individual models, select all, clear the list, or turn off **Use selected models**. When the profile has no subagent model configuration, the plugin selects all currently available models and writes the choice to the DSH profile. Existing choices (including an explicit disabled setting) are preserved, while newly added models require manual selection. A running or resumed session uses the current settings for its next delegation after its DSH process receives the update. Setting only a default child model preserves the profile’s explicit-selection policy.

## Update a local checkout

```bash
paseo plugin reload paseo-dsh-direct
```

The generated modules are already in the checkout. If you changed source that enters the bridge bundle, or the version, run `npm run build` first (after one `npm ci`); otherwise reload is enough. For a Git- or npm-installed plugin, update with `paseo plugin update paseo-dsh-direct --yes`.
