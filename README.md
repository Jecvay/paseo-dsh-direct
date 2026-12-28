# paseo-dsh-direct

English | [中文](README.zh.md)

Native [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) provider for [Paseo](https://github.com/getpaseo/paseo) — drive a local `dsh` agent across Paseo Desktop, Web, iOS, and Android with streamed thinking, native plan approvals, subagents, tool images, and live metrics.

`Paseo >= 0.16.0` · `dsh 0.4.x` · `npm:paseo-dsh-direct` · [MIT License](LICENSE)

![DeepSeek Harness Direct in Paseo: native plan approval, model and permission controls, turn and session metrics, and the subagent model picker](assets/readme/showcase.png)

## Install

Install `dsh` (`0.4.x`) on the machine running the Paseo daemon (macOS, Linux, or Windows). On Windows, a DSH Desktop installation is detected automatically when `dsh` is not on `PATH`.

For the npm CLI, install `npm install -g @deepseek-ai/dsh@0.4.0-rc.1` using Node `^24.22.3 || >=26.13.1`. Staying on dsh 0.3.x? Pin the plugin to `npm:paseo-dsh-direct@0.3.3`.

In Paseo, open **Settings → Plugins → Install Plugin** and paste one of the sources below:

- **npm (latest, recommended):** `npm:paseo-dsh-direct`
- **Paseo plugin registry (reviewed release):** `jecvay/paseo-dsh-direct` — [official listing](https://paseo.sh/plugins/jecvay/paseo-dsh-direct), installs the exact version the listing pins (CLI: `paseo plugin add jecvay/paseo-dsh-direct`)
- **Git:** `https://github.com/Jecvay/paseo-dsh-direct`

To update, run these commands on the daemon machine (the Paseo app has no in-app update button). An npm install follows its dist-tag (`latest` by default), a Git install follows the remote's default branch, and a registry install stays on the release its listing pins until the listing updates.

```bash
paseo plugin update paseo-dsh-direct --check   # check for a newer release
paseo plugin update paseo-dsh-direct --yes     # install the available release
```

<details>
<summary>Plugin settings and installing from source</summary>

- **Plugin loading disabled:** if your Paseo daemon disables plugins by default, set `"pluginsEnabled": true` at the top level of `config.json` and run `paseo daemon reload`.
- **Install a specific Git ref via CLI:**
  ```bash
  paseo plugin install github:Jecvay/paseo-dsh-direct --ref <tag-or-commit>
  ```
- **Install from a local checkout:**
  ```bash
  git clone https://github.com/Jecvay/paseo-dsh-direct.git
  cd paseo-dsh-direct
  paseo plugin install "$PWD"
  paseo plugin ls
  paseo provider models dsh-pi
  ```

</details>

See the [installation guide](docs/en/installation.md) for CLI options and environment variables, or [compatibility](docs/en/compatibility.md) for tested version combinations.

## Why "Direct"

Most `dsh` integrations go through ACP, a generic protocol that every agent can speak. In practice, ACP strips away runtime-specific features and leaves streaming, approvals, and session controls feeling rough. This plugin skips ACP and talks to `dsh` natively, so what `dsh` does shows up in Paseo the way Paseo expects:

| Capability | Native Paseo experience |
|---|---|
| **Streaming & reasoning** | Replies and thinking stream smoothly as true incremental output instead of arriving in chopped pieces, and concurrent sessions are batched so parallel subagents stay smooth over WebSocket and relay links. |
| **Tools, plans & media** | Native tool approval and question cards, full Markdown plan review cards (`Approve` / `Keep planning`), image and file attachments, and inline rendering of tool-returned images (such as `read_image`). |
| **Subagents** | DSH subagents appear in Paseo's subsession track, side panels, and parent launch cards, with per-model allowlist controls in settings. |
| **Agent Teams** | DSH's native Agent Teams mode can be toggled for an open session while idle, or configured for new sessions in plugin settings (follow the DSH profile default, enabled, or disabled). Profiles without the Agent Teams service hide the session toggle. |
| **Sessions & runtime** | Import and resume local DSH sessions while keeping their native session IDs. Idle runtimes are safely reclaimed only when DSH reports no pending agents, jobs, goals, inboxes, or reminders. |
| **Commands & MCP** | DSH slash commands (`/compact`, `/plan`, `/goal`, …) and user skills appear in Paseo's `/` menu. Paseo stdio and streamable HTTP MCP servers mount directly into DSH. |
| **Usage & metrics** | Live token and context-window meter (updating immediately after compaction), plus timeline cards for goal, plan-mode, permission, and compaction events. On Paseo 0.17.2+, completed turns show model, elapsed time, tokens, and cache hit rate, and session details show cumulative turns and totals. |

## Use & Configure

Start a new conversation and pick **DeepSeek Harness** (`dsh-pi`). Existing local DSH sessions appear under **Import session** and keep their native history.

The default DSH profile is `paseo-dsh-direct`. A fresh install creates it from DSH's official `web` template at `~/.dsh/profiles/paseo-dsh-direct` (or under `$DSH_HOME` when set), without modifying Paseo or DSH core. The plugin only creates the profile where its directory is missing or empty; a non-empty directory without a manifest is reported, never replaced. An installation that already has the earlier `paseo` profile keeps using it while that profile still has the `web` template's bundles and no known other adapter's bridge, so upgrading does not move or copy your settings. Configure model routes, default model, and permission presets in the active profile's `cordis.patch.yml`; to move an earlier `paseo` profile to the new name, follow the [upgrade steps](docs/en/installation.md#start-a-conversation). Profiles do not share providers: to reuse third-party models configured in DSH Desktop's `desktop` profile or another profile, merge its `llm-pi-ai` and `agent-default-model` entries into the active profile; see [sharing model providers](docs/en/installation.md#share-model-providers-with-other-dsh-profiles). The plugin cannot launch the `desktop` profile itself.

Adjust plugin settings in Paseo under **Settings → Plugins** (open the settings button on the plugin's row; connection settings apply to newly started bridges, and the Agent Teams default applies to new sessions):

| Setting | What it controls |
|---|---|
| **Executable** | Path or command for `dsh`. Overridden by `PASEO_DSH_EXECUTABLE`. |
| **Profile** | DSH profile name (default: `paseo-dsh-direct`; an eligible `paseo` profile from an earlier version stays in use). Overridden by `PASEO_DSH_DIRECT_PROFILE`; the earlier `PASEO_DSH_PROFILE` still works and is used only when the new name is unset. Named profiles are not auto-created. |
| **在 Provider 名称中显示插件作者** | Show the plugin author in the provider name. Off by default. Turn it on to see `DeepSeek Harness (Jecvay)` in the provider list and conversation switch prompt on this host. |
| **Startup timeout** | Seconds (`1`–`600`, default `15`) to wait for the bridge ready signal after spawning `dsh`. Slow cold starts may need `120`–`300`; Paseo's own first-connection limit may still apply. See [timeout limits](docs/en/installation.md#startup-timeout). |
| **Agent Teams** | **Agent Teams for new sessions** chooses whether new Paseo sessions follow the DSH profile's `agent-team` default, enable Agent Teams, or disable it. Press **Save settings** in the same section to apply the choice to new sessions. Open sessions can toggle Agent Teams individually while idle. |
| **Subagents** | Search and pick which models subagents may use via **Edit models**. A profile without subagent model settings starts with all available models selected. Models added later require opt-in. See [subagent models](docs/en/installation.md#subagent-models). |

**Executable lookup order:** `PASEO_DSH_EXECUTABLE` → Settings (`Executable`) → `agents.providers.dsh-pi.command` → `dsh` on `PATH` (on Windows, falls back to the `dsh` bundled with DSH Desktop).

> **Note:** If a native DSH session is still open in another client (such as the DSH terminal UI), release it there before importing or resuming it in Paseo.

## Versioning & Compatibility

- The plugin's `major.minor` tracks the DSH line it supports (`0.4.x` ↔ `dsh 0.4.*`); `patch` is the plugin's own release counter.
- Minimum Paseo version is `0.16.0`. Newer host features (provider turn/session metrics on `0.17.2+`) activate automatically via capability negotiation and degrade cleanly on older hosts.

See [compatibility](docs/en/compatibility.md) for the full version policy and tested Paseo / DSH combinations.

## Development

```bash
npm ci
npm run setup:hooks
npm run verify:generated
npm run typecheck
npm test
npm run verify:package
npm run verify:notes
npm run verify:docs
```

**Documentation:** [English installation guide](docs/en/installation.md) · [English compatibility](docs/en/compatibility.md) · [Documentation index](docs/README.md) · [中文 README](README.zh.md)

## License

[MIT](LICENSE)
