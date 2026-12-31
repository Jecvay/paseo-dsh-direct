# Changelog

## 0.4.3

- Import selected DSH Desktop providers and models into the active profile in the same DSH home. Open **Import from DSH Desktop** in plugin settings, preview the source, then select what to import. Desktop stays read-only. Credentials and the default model stay in their existing locations.
- Import preserves existing provider settings and asks before replacing a conflicting model within a matching provider. Once the write completes, Paseo refreshes its model list separately. [Import steps and limits](docs/en/installation.md#share-model-providers-with-other-dsh-profiles)

## 0.4.2

### 🎉 Hello, 2027! · New Year Edition

Our first release of 2027 makes it easier to choose a model, follow your agent’s progress, and stop a long command in Paseo.

- **Choose your model.** Pick from models available in the active DSH profile. New sessions use an available model if the configured default is missing. The model picker respects each model's default reasoning effort. Resumed sessions keep their recorded selection.
- **Follow progress.** Track DSH tasks above the composer and in the timeline. Successful `todo_write` calls no longer clutter the conversation. Failed top-level calls remain visible.
- **Stay in control.** Run long commands such as `/compact` for up to 30 minutes. After two seconds you can see and stop the command as an active turn. Maintenance commands do not increase the model turn count.

Update in Settings → Plugins and reload. To use providers configured in DSH Desktop, [merge their settings into the active profile](docs/en/installation.md#share-model-providers-with-other-dsh-profiles).

Thanks to everyone who opened an issue, contributed code, or used the plugin this past year. Happy hacking in 2027! 🥂

## 0.4.1

- Add DSH Agent Teams controls. When the active DSH profile mounts the Agent Teams service, open sessions can enable or disable DSH Agent Teams from Paseo session settings while idle, and the control follows changes made in DSH. Plugin settings under **Agent Teams** choose whether new sessions follow the DSH profile's own default, enable Agent Teams, or disable it; resumed sessions keep DSH's saved choice.
- Profiles without the Agent Teams service hide the session control and behave as before. No Paseo minimum version change; update the plugin to 0.4.1 and reload it.

## 0.4.0

- Support dsh 0.4.x, including the current dsh 0.4.0-rc.1 release. Plugin 0.4.x matches every dsh 0.4.x and ignores the `-rc.N` suffix. Users staying on dsh 0.3.x can pin `npm:paseo-dsh-direct@0.3.3`.
- Reuse third-party models from DSH Desktop or another DSH profile: profiles keep separate model routes, so the plugin's `paseo-dsh-direct` profile does not read them automatically. Merge the `llm-pi-ai` and `agent-default-model` entries from DSH Desktop's `desktop` profile (`$DSH_HOME/profiles/desktop/cordis.patch.yml`, default `~/.dsh`; or another profile) into the active profile's `cordis.patch.yml`, or point the Profile setting at another web-template profile. Credentials saved in `$DSH_HOME/.credentials.yaml` work across profiles in the same DSH home. The plugin cannot launch DSH Desktop's reserved `desktop` profile and now explains how to move its providers; profiles without the web template, such as `acp`, get the same guidance.
- No Paseo minimum change (`>=0.16.0`). Update the plugin to 0.4.0 and reload it; running sessions keep their existing `dsh`.

## 0.3.3

- Validate the 0.3 line against dsh 0.3.0-rc.5 and point the install instructions at it. dsh numbers its releases with an `-rc.N` suffix and tags `0.3.0-rc.5` as `latest` on npm, so `0.3.0-rc.5` is the current 0.3 release, not a preview.
- No runtime or configuration changes. Plugin 0.3.x matches every dsh 0.3.x and ignores the `-rc.N` suffix, so 0.3.2 already runs on dsh 0.3.0-rc.5 and updating is optional; this release changes only the documented baseline. If you do update to 0.3.3, reload the plugin afterwards.

## 0.3.2

- Plugin settings and the subagent model editor now follow your Paseo language. Supported languages include Arabic, Brazilian Portuguese, English, French, Japanese, Korean, Russian, Simplified Chinese and Spanish.
- Settings are grouped into Display, Connection and Subagents. The executable path has its own full-width field, and shorter hints make the page easier to scan on narrow screens.
- Update from Settings → Plugins. Your saved settings carry over. Paseo may show the plugin description in English for direct installs.

## 0.3.1

- To distinguish this provider in the provider list and conversation switch prompt, enable **在 Provider 名称中显示插件作者** in plugin settings. The default name is `DeepSeek Harness`. Enabling the switch shows `DeepSeek Harness (Jecvay)` on this host.
- The default DSH profile for new installs is now `paseo-dsh-direct` instead of the generic `paseo`, so a fresh install no longer shares a profile with other Paseo-to-DSH adapters. It is created under the DSH home (`~/.dsh` by default) from DSH's `web` template.
- An existing installation keeps using its earlier `paseo` profile while that profile still has the web template's bundles and neither of the bridge bundles this plugin recognizes in other adapters (`dsh-paseo-bridge`, `@deepseek-ai/dsh-paseo`). Model routes, the default model, permission presets and subagent model choices stay in place; nothing is moved or copied.
- A `paseo` profile that fails those checks is left untouched: the plugin uses or creates `paseo-dsh-direct` and writes one explanatory line to the daemon's stderr. Copy the old profile's `cordis.patch.yml` into the new profile to keep its model routes, and reinstall any DSH plugins added to the old profile; the upgrade steps are in the installation guide.
- The profile override now has a plugin-owned name, `PASEO_DSH_DIRECT_PROFILE`, so users can select this plugin's profile with a variable other Paseo-to-DSH adapters ignore. The earlier generic `PASEO_DSH_PROFILE` is still read and remains shared, so it can still select this plugin's profile; the new name wins when both are set, and existing daemon environments need no change.
- Explicit choices still override the automatic default, and `PASEO_DSH_DIRECT_PROFILE` takes precedence over the `Profile` setting. Update the plugin to 0.3.1 and reload it; an installation whose `paseo` profile is eligible needs no configuration change.

## 0.3.0

- Use this line with dsh 0.3.x and Paseo 0.16.0 or later. For the npm CLI, dsh 0.3.0-rc.1 requires Node `^24.22.3 || >=26.13.1`. Users staying on dsh 0.2.x can pin `npm:paseo-dsh-direct@0.2.31`. Support for dsh 0.1.x has ended.
- Respect the profile’s default child model and explicit model selection settings. Running and restored sessions use the updated choices once their DSH process receives them.
- Keep answers to questions with a shared heading distinct across supported Paseo clients and identify MCP tools in approvals and the timeline.
- Omit failed usage readings and keep DSH side conversations out of the subagent track.

## 0.2.31

- Stop `dsh --profile paseo` children from accumulating after a session bridge fails or is replaced. The plugin now tracks every bridge it creates, closes all of them when the connection closes, keeps a failed session answerable so Paseo can release its runtime, and lets the same agent open again instead of failing with `Session already exists`.
- Close leftover bridge children when the plugin worker exits unexpectedly, so a crashed worker no longer leaves detached `dsh` processes running until the daemon restarts. A hard kill of the worker still relies on the child seeing stdin EOF.
- Update the plugin to 0.2.31 and reload it; no configuration change is needed.

## 0.2.30

- Add a resident `Jobs` log panel beside the conversation for DSH background jobs. Click a job summary or `Panel` in the Jobs popover to open it: Paseo 0.19 and later show the panel side by side on desktop, while Paseo 0.16 to 0.18 open it in the right Explorer column. The panel keeps up to 32 KiB of live tail output, switches between multiple jobs, and stops a job without ending the model turn.
- Remember the selected job across panel reloads. The saved selection carries the DSH runtime generation, so a restarted session does not retarget a reused job id. If the saved job disappears, the panel names it and falls back to a live job; if every panel-open path fails, the popover stays open with an error instead of disappearing silently.
- Paseo 0.11 to 0.15 keep their existing behavior: no background-job subscriptions, pill, or panel. The minimum Paseo version remains `>=0.11.0`.
- Update the plugin to 0.2.30 and reload it; no configuration change is needed.

## 0.2.29

- Show a live `Jobs` pill above the composer on Paseo 0.16 and later whenever a DSH session or its local subagents run background work. Open it to see each job's command, status, elapsed time, source, and the latest 32 KiB of output; reading that preview does not consume the model's `job_output` cursor. Stop one running job without waiting for the model turn to finish. Paseo 0.11 to 0.15 skip the pill and keep the existing conversation, settings, timeline, and idle-cleanup behavior.
- Fix idle runtime cleanup on DSH 0.2.2: inspect jobs owned by every live agent plus jobs whose agent is already being torn down, and read the host-wide schedule catalog instead of assuming a page is an array. An idle session can now be released when nothing is running, while a session with live background work stays protected.
- Update the plugin to 0.2.29 and reload it; no configuration change is needed.

## 0.2.28

- Tell users how to recover when the DSH bridge misses its readiness deadline: when the plugin's own deadline fires before Paseo's 30-second connection limit, the error names the `Startup timeout` setting under the plugin's Connection settings and points to its `1`–`600` second range. At the `600` second maximum it says the bridge may be failing for another reason instead of suggesting a larger value.
- Show the effective bridge startup timeout in `paseo provider diagnostic dsh-pi` (`15s (default)` or `<n>s (plugin setting)`), so a saved value can be checked without waiting for a slow launch. The settings hint now suggests `120`–`300` seconds for slow cold starts, for example on Windows; the docs explain that Paseo's own first-connection limit may still end the initial connection at 30 seconds.
- Document that Paseo stores plugin settings per plugin ID (the installation record) and deletes them when the installation is removed. Note the needed timeout before switching install source, then enter it again after the new installation starts. The plugin cannot migrate settings across plugin IDs.
- Update the plugin to 0.2.28 and reload it; no configuration change is needed. The default startup timeout remains `15` seconds.

## 0.2.27

- Name the Paseo plugin listing **DeepSeek Harness Direct** (`DeepSeek Harness 直连版` for the `zh-CN` registry listing), refresh the English and Simplified Chinese descriptions, and add `OVERVIEW.zh-CN.md` for the Simplified Chinese listing. The provider label inside Paseo stays **DeepSeek Harness** (`dsh-pi`); the registry listing and the plugin's entry in current Paseo read **DeepSeek Harness Direct**.
- Add three 16:9 WebP screenshots under `assets/media/` and declare them in `paseo-plugin.json` `media`: native plan review, subagents with turn and session metrics, and the subagent model picker. Add a compact showcase image to `README.md` and `README.zh.md` (not packed into the npm tarball).
- Keep Paseo `>=0.11.0` compatibility unchanged. Paseo ignores the new `translations` field (the registry reads it for the `zh-CN` listing), and `media` is supported since 0.11.0. No runtime or configuration changes; update only if you want the new listing name and screenshots.

## 0.2.26

- Ship the generated DSH bridge and plugin version modules directly in the npm tarball and Git repository, and remove the manifest `build` step and `postinstall` hook. Paseo now compiles the shipped TypeScript without running an install-time npm build, removing the unlocked dependency install that blocks official `paseo.sh/plugins` registry review and avoiding host `npm ci`/lockfile issues. (An npm-source install still uses the host npm to fetch the package itself.)
- Replace the direct `@getpaseo/client` type import in `index.server.ts` with a local structural type, so clean npm and Git installs compile without the host client package present.
- Update the package description and installation/compatibility docs for no-build packaging and the official `paseo.sh/plugins` registry. Contributors now install Git hooks explicitly with `npm run setup:hooks` after `npm ci`.
- Update the plugin to 0.2.26 and reload it; no configuration change is needed.

## 0.2.25

- Refresh `README.md`, `README.zh.md`, `docs/en/installation.md`, and `OVERVIEW.md` so the public docs and npm/registry pages reflect the current feature set: incremental streaming with concurrent subagent batching, native plan review, image/file attachments and tool-returned images, native subagent subsessions and model selection, Paseo 0.14+ safe idle cleanup, MCP passthrough, Windows DSH Desktop auto-detection, and Paseo 0.17.2+ turn and session metrics.
- Restructure both READMEs around quick installation and a side-by-side native capability table under `Why "Direct"`, move detailed bridge startup timeout limits into `docs/en/installation.md`, align Chinese README coverage with English, and fix English README links that previously pointed to Chinese docs/anchors.
- Documentation-only release; no runtime or configuration changes.
- Verified with `npm ci`, build, all four typecheck targets, 354 tests (351 pass, 3 environment-gated skips), notes and documentation gates, `npm pack --dry-run`, and `git diff --check`.

## 0.2.24

- Show the turn and session statistics Paseo 0.17.2 added for provider plugins. A completed turn now carries provider-measured Model, Elapsed, Tokens and Cache rows; session details show Turns, cumulative Tokens and the session cache-hit share. Paseo 0.11 through 0.17.1 keep working: they ignore the new turn fields and never receive the session metrics event, so `requirements.paseo` stays `>=0.11.0` (Refs #101).
- Report a resumed session's existing token totals as soon as it opens, then count only the new turn's delta. A resumed session without a token snapshot uses its first token reading as the baseline, so earlier history is never charged to the current turn.
- Count Turns from completed native turns; failed and canceled turns keep their error or cancellation state and do not add a turn or footer metrics. Cache uses DSH's uncached input, cache-read and cache-write buckets; rows with missing data are omitted instead of shown as zero.
- Update the plugin to 0.2.24 and reload it; no configuration change is needed.
- Verified with build, all four typecheck targets, the full test suite, notes and documentation gates, and an isolated Paseo 0.14 host that loaded the plugin and completed a real turn with the new optional fields. That E2E's later idle-reclaim check times out on DSH 0.2.2-rc.5 for both this candidate and the unchanged baseline, so it is not counted as validation. Also verified in the Paseo 0.17.3 web renderer against an isolated 0.17.3 daemon: the turn stats popover showed Model/Elapsed/Tokens/Cache, the context details showed Turns/Tokens/Cache, and both survived a page reload. A real installed client and a physical phone remain unverified.

## 0.2.23

- Fix steering a busy turn showing the same user message twice. Paseo records the accepted input, and the plugin also projected the DSH-native `user/message` without the host `clientMessageId`, so Paseo treated them as two messages. The bridge now registers the native message UUID and the host client ID before `agent.steer`, attaches the client ID to that one committed `user/message` notification, and the projector passes it through. Paseo merges the pair into one row and keeps the native `messageId`.
- Correlate by native message ID only, so two identical steers stay two rows and an unrelated same-text message stays untagged. The correlation is never written into DSH history; replay from stored events still yields one row per input. A queued steer DSH discards drops its correlation, so it cannot alias a later message.
- Capture the active turn ID before awaiting the steer request, so the acknowledgement names the turn the input joined even if it ends mid-request.
- Update the plugin to 0.2.23 and reload it; no configuration change is needed.
- Verified with build, all four typecheck targets, tests, notes and documentation gates, plus an isolated real Paseo 0.16.2 + DSH host run. Real client display of an existing agent after a live steer remains for user acceptance after release.
## 0.2.22

- Reopen agents that failed to open after a Paseo crash or force-stop. When Paseo disconnects or shuts the plugin down, the plugin now closes its DSH sessions, so a stale `dsh` child no longer holds the session lock. Reopening the same agent after a Paseo restart should no longer fail with `already owned by an active write handle` (#99, contributed by @frederick-wang).
- If cleanup after a crash or force-stop gets stuck, the plugin exits within 10 seconds instead of hanging. Normal plugin unload still shuts down cleanly.
- Update the plugin to 0.2.22 and open those agents again. Reopening an agent after a real daemon crash has not been tested yet and remains for user acceptance after release.
- Verified with build, all four typecheck targets, 324 tests (321 pass, 3 environment-gated skips), notes and documentation gates, and unit tests for disconnect, `SIGTERM`, `SIGINT`, repeated triggers, connections that finish during cleanup, the 10-second limit, and normal unload.
## 0.2.21

- Open stored `dsh-pi` agents again when their history, prompts, or tool output contain U+2028 or U+2029. Before this release, opening such an agent showed `Couldn't refresh agent history.` and the history refresh timed out. The plugin now treats only LF (`\n`) as a message boundary; `node:readline` also split messages at those characters inside valid JSON strings.
- Open existing agents that have a stored `permissionPreset` or `planMode` setting again. Paseo sends both back in `providerOptions`; the plugin now accepts those two keys with type checks and still rejects unknown keys. New sessions use the stored values, explicit settings win, a stored preset the profile no longer has is ignored, and plan mode is skipped when the profile has no `/plan` command. Resumed sessions keep DSH's recorded plan and permission state, so a plan approval or permission change made in DSH is not overwritten on reopen.
- Log unparseable bridge output as its length plus a short SHA-256 digest, and log `id: null` request errors as only the numeric code. These two diagnostics no longer copy history text, source code, or credentials into daemon logs (contributed by @frederick-wang in #98).
- Update the plugin to 0.2.21 and reopen the affected agents. No configuration change is needed.
- Verified with build, all four typecheck targets, 318 tests (315 pass, 3 environment-gated skips), notes and documentation gates, plus a real child-pipe round trip and a bridge stdin request carrying U+2028/U+2029. Reopening a real stored agent in Paseo remains for user acceptance after release.

## 0.2.20

- Show the complete Markdown from DSH `exit_plan_mode` in Paseo's native plan tool card, including live updates and restored history (Refs #96).
- Show binary `plan-review` questions as native plan approvals. Return the original DSH choice for Approve and Keep planning; keep actual interruption and cancellation separate. Preserve the generic UI for other question groups and keep Paseo 0.11 supported.
- Report canceled questions using DSH's native cancellation error shape so interrupting plan review ends the turn instead of calling the model again with a generic tool error.
- Verify real Paseo 0.15.4 with DSH 0.2.2-rc.1 and rc.3 using an isolated loopback model: complete plans, approval, revised proposals, interruption without another model call, and history replay. Build, typechecks, 302 passing tests and documentation gates pass. Real browser and physical mobile plan rendering remain unverified.

## 0.2.19

- Coalesce streamed assistant text, reasoning, and tool-call updates per session across root and subagent sessions using a leading-edge plus 120 ms window (`server/stream-coalescer.ts`), preventing parallel subagent broadcasts from flooding WebSocket/relay clients (Refs #94).
- Defer `tool-call-delta` argument JSON parsing until flush (`materializeToolCall`) while preserving `sub_agent` `childSessionId` links, block adjacency, settled message tails, and causal flushes before durable events, subagent correlation, interactions, turn ends, and session teardown.
- Keep Paseo 0.11 and later supported without changing `client/`, `shared/`, or the DSH bridge protocol.
- Verified with build, all four typecheck targets, 280 passing tests (two environment-gated skips), notes and documentation gates, and `git diff --check`. Live Paseo Web UI + Relay validation remains for user acceptance after release.

## 0.2.18

- Allow the bridge ready wait to be configured in host settings as 1–600 whole seconds, with the existing 15-second default. Apply changes to newly started bridges and preserve executable/profile settings when the timeout text is invalid (#91, contributed by @yuchi0531).
- Keep the setting scoped to the ready signal after DSH is spawned. Profile preparation, initialization requests and Paseo's outer 30-second connection/settings request limits retain their own deadlines; longer waits do not solve startup deadlocks or concurrent resource contention.
- Cancel pending startup processes when the plugin unloads, before the host's forced shutdown can leave them behind. Preserve the normal shutdown path for bridges already in use.

## 0.2.17

- Display DSH subagents in Paseo's native subsession track, panels, and parent timeline cards. Correlate live and restored child sessions, exclude inherited fork events, and retain root-only usage reporting. Hosts without `session.subsession` keep the parent launch card.
- Validate persisted child-session identity and parent ownership before restoring its history. Wait for exact parent call identity when parallel children finish early, and open nested children after their parent. Release matched child-call records after correlation.
- Verified with build, all four typecheck targets, 259 passing tests (two environment-gated skips), notes and documentation gates, and `git diff --check`. The isolated real Paseo/DSH E2E remained skipped because its pinned Paseo 0.14 runtime dependencies were unavailable.

## 0.2.16

- Send streamed text and reasoning as individual deltas instead of repeatedly transferring the accumulated reply. Preserve repeated whitespace and indentation, and append only the unstreamed suffix when a reply settles (#83, contributed by @frederick-wang).
- Display images returned by tools in live conversations and restored history. Read images through DSH's attachment service, store verified bytes in a persistent cache, and show a warning for individual image failures without failing the turn (#85, contributed by @frederick-wang).
- Share concurrent reads and writes of the same image while retaining each block's name and position. Recheck completed cache entries for corruption, use native file URLs for Windows network paths, and keep attachment and filesystem error details out of image notifications.
- Simplify deferred notification handling while preserving event order. Verify actual bridge JSON output and delayed-image ordering, and test streaming contracts without copying Paseo's internal mapper.
- Keep Paseo 0.11 and later supported. Build, all four typecheck targets, 314 passing tests, and notes and documentation gates verify the release; two environment-gated tests are skipped. This release preparation does not repeat live-model, browser or native-device tests.

## 0.2.15

- Keep the settings page compact with an Edit models button. Model selection opens in a host dialog on wide layouts and a bottom sheet on narrow layouts, with internal scrolling. Closing the editor preserves unsaved choices and search text; clients without the modal components keep a collapsed inline editor.
- Make section headings more prominent and shorten field labels and help text. Save actions explain that changes apply to new sessions; model selection, missing catalog entries, refresh failures and unsupported profiles use clearer status and recovery messages.
- Keep Paseo 0.11 and later supported. React Native 0.81.5 is a development dependency for checking the themed headings; clients continue to use the host runtime.
- Verified with a clean dependency installation, build, four typecheck targets, 283 passing tests (two environment-gated skips), notes and documentation gates, package contents, and both entries compiled by the real Paseo 0.13.2 plugin compiler. Source previews with mocked host controls cover desktop and narrow layouts, modal scrolling, draft/search preservation, validation and discard. Missing modal exports are checked with a mocked runtime; real Paseo clients and native devices have not been retested for this release.

## 0.2.14

- Add a read-only safety query for Paseo 0.14 idle runtime cleanup. The provider refuses cleanup while DSH inspection APIs report pending agents, inbox messages, maintenance, jobs, subagent completion delivery, goals or reminders. Missing required inspection capabilities or failed checks keep the runtime alive; normal session use remains available.
- Keep Paseo 0.11 and later supported through capability negotiation; development SDK types move to 0.14.0 and the lockfile to Zod 4.6.7.
- Verified in an isolated Paseo `0.14.0` Daemon with real `@getpaseo/server`/`client` 0.14.0 and real dsh `0.2.1-rc.4` over a loopback scripted model: both plugin subprocesses load, a full turn completes, idle safety allows collection, a running dsh background job vetoes it, collection after the job finishes exits the dsh child, the next message and `agent.reload()` resume the same native session id, and a `session_open` MCP server plus a per-agent tool reach the model's tools. The one-hour idle window is simulated with an injected clock. Local gates: build, four typecheck targets, 283 tests passing (two environment-gated skips), notes and documentation gates.

## 0.2.13

- File tool cards show their path, read window and old/new text again: the adapter read `filePath` and `path`, while DSH sends `file_path`, `old_string` and `new_string`. Shell cards read the working directory from `workdir`, and tools are recognized by exact name, so `todo_write` no longer renders as a file write and MCP tools stay generic.
- Question replies reach DSH intact. A single-choice label containing a comma is matched whole instead of being split, cached and typed answers keep their text after the comma, and multi-select answers match complete labels before treating the remainder as custom text. Paseo joins multi-select answers with commas, so the rare combination of labels `A`, `B` and `A, B` still cannot be told apart; that needs a structured answer format in Paseo.
- Closing a connection while a session is starting no longer leaves a bridge running. The connection tracks pending opens and acquired bridges, stops initialization after closure, waits for cleanup before finishing, and shares one cleanup promise when several paths close the same bridge.
- Verified on the merged `main` with DSH `0.2.1-rc.2`: build, all four typechecks, 241 tests passing with one pre-existing skip, notes and documentation gates. Earlier isolated checks covered question round-trips through Paseo's own serializer and real DSH startup races at 114 ms and 1901 ms, both ending with no running process and no ready event. Native mobile, real compaction and whole-daemon restart recovery were not tested for these changes.

## 0.2.12

- Choose which models subagents may use from the DeepSeek Harness settings page. Search by model or provider, select individual models, select all, clear the list, or disable model selection. Saved choices go directly into the DSH profile and apply to new sessions.
- On first initialization, select all currently available models when the profile has no explicit subagent model settings. Preserve existing choices, including disabled settings and empty lists; models added later require selection. Show unavailable providers and retain selected models missing from the current catalog.
- Reject stale settings edits and drafts from a different executable, DSH home or profile. Refresh the daemon-resolved launch configuration before opening settings bridges, and release each bridge after the operation.
- Verified with DSH `0.2.1-rc.2` in an isolated home: initialization, persistence, stale-edit rejection and existing session policies. Tested the real Paseo `0.13.2` Web UI at desktop and narrow widths, in light and dark themes, including search, selection, validation and save/reload. Screenshots were captured; native mobile devices and image-based aesthetic review were not tested.

## 0.2.11

- The context-window meter now drops as soon as a compaction finishes on dsh 0.2.1 or later, instead of waiting for the next request. The bridge reads the `projectedTokens` projection, which folds the compaction's shadow price into the last request's prompt size, and falls back to the raw prompt size on older dsh. Compaction cards also gain the real token count on dsh 0.2.1+, because they read the same shadow price.
- The import session list no longer times out on large histories. Title folding decodes each session's log, which cost about 30 seconds on a 350-session history and overran the bridge's 30-second request deadline, so `session.list` failed and the picker came up empty. The bridge now filters by cwd, matches the query and applies the limit before folding titles, folds only the rows it returns, caches folded titles for the bridge's lifetime, and gives the request a 120-second deadline.
- Verified against dsh `0.2.1-rc.2` (bridge handshake, catalogs and `session.list` over a real 350-session history) and Paseo `0.12.0` (provider availability, diagnostics and model catalog through the daemon).

## 0.2.10

- The settings screen no longer shows "Save" twice. The row is now labelled "Apply settings" with the note "Changes apply to new sessions.", and its button says "Save". The per-field hints keep only the environment-variable override.
- Goal cards no longer repeat what dsh's own `/goal` output already shows. A goal change made while a `/goal` command runs (create, edit, pause, resume, clear) gets no card, because dsh prints "Goal created", "Goal paused" and so on itself. Changes made by the model's goal tool or by dsh's goal driver still get cards for every operation (create, edit, pause, resume, complete, block, clear), and the "Goal continued" card for automatic rounds is unchanged. Old cards in replayed history still render.

## 0.2.9

- The plugin loads in Paseo again. 0.2.8 passed the icon name `terminal` for the settings screen, and Paseo only accepts Lucide export names such as `Settings`, so it showed the plugin as "Failed" with "Unknown Lucide icon: terminal". That dropped the whole client contribution: the settings screen and the timeline cards added in 0.2.8 were missing, and cards showed "Plugin timeline item unavailable.". The settings screen now uses the `Settings` icon, available in Paseo 0.11.0 and later, and a test pins client icons to names Paseo accepts.

## 0.2.8

- Paseo has a settings screen for the plugin (Settings → DeepSeek Harness) where you set the dsh executable path and profile; it works in the mobile apps too. `PASEO_DSH_EXECUTABLE` and `PASEO_DSH_PROFILE` still take precedence, and changes apply to new sessions (#9).
- Goal changes (set, edit, pause, resume, complete, block, clear and auto-continue rounds), plan mode switches and permission preset changes appear as compact cards in the Paseo timeline, including in replayed history (#8).
- The plugin is built against the Paseo plugin SDK 0.12.0 and still supports Paseo 0.11 and later.

## 0.2.7

- The dsh provider works with dsh `0.2.1`. dsh writes some of its own logs to stdout, such as the model-catalog line from a DeepSeek account login, and the bridge used to fail on that line with "DSH bridge wrote invalid JSON". The bridge now forwards any stdout line that is not a JSON object to stderr and keeps reading (contributed by @rayzart in #74).
- Tested by @rayzart with dsh `0.2.1-rc.2` on Paseo 0.11.4, signed in with a DeepSeek account and no API key: `paseo provider diagnostic dsh-pi` reports the provider available with its models, and a real turn completes. Unit tests cover protocol messages, log lines, truncated JSON and non-object JSON.

## 0.2.6

- Paseo's context-window ring fills and stays filled for dsh sessions. The plugin published a per-assistant-message usage reading beside the bridge's cumulative one; Paseo replaces `lastUsage` whole, and that reading carried neither the context window nor the folded cache totals, so it overwrote the complete reading. The bridge is now the only source of session usage.
- A regression test asserts that an assistant message reports no session usage, and that the bridge's reading passes through with all five fields.
- Verified against dsh `0.2.0-rc.2` and Paseo daemon 0.11.2: before the change a dsh agent's `lastUsage` held only `inputTokens` and `outputTokens`; after it, 91 consecutive readings of a real tool-using session each carried `cachedInputTokens`, `contextWindowMaxTokens` and `contextWindowUsedTokens`.

## 0.2.5

- dsh starts on Windows when it is installed through npm (`dsh.cmd` / `dsh.ps1`), with DSH Desktop's registered `dsh`, or with only DSH Desktop installed: the plugin runs the command the wrapper runs, without a shell. A `dsh` on `PATH` takes precedence over Desktop (#48).
- Text files check out with LF on every platform (`.gitattributes`), so the docs and notes gates pass on Windows.
- Tested on Windows 11 with dsh `0.2.0-rc.2` (npm `dsh.cmd`, DSH Desktop only, mise `dsh.exe`: bridge handshake, catalogs, session list, no leftover processes) and on Linux. No real model turn was run for this release.

## 0.2.4

- Paseo shows token usage and context-window fill for dsh sessions: the bridge forwards dsh's `tokenUsage` and `contextPressure` projections as Paseo session usage (contributed by @TyposBro in #54).
- The provider and plugin icons are the DeepSeek whale from dsh's own web frontend (`@deepseek-ai/dsh-web-frontend`, MIT). The provider icon is a single-colour glyph that follows Paseo's theme colour; the previous gradient icon drew only its eye and smile.
- The build works on Windows, where esbuild reports output paths with backslashes (contributed by @LionGG in #49).
- Tested with dsh `0.2.0-rc.2`: profile and handshake checks, catalogs and session list. Usage forwarding is covered by unit tests; a real model turn was not run for this release.

## 0.2.3

- The provider registers `command: ["dsh"]`, so the Paseo configuration `agents.providers.dsh-pi.command` and `env` choose the dsh executable. `PASEO_DSH_EXECUTABLE` still takes precedence when set; `status()` checks the same executable a session launches.
- Connecting fails with a clear message when the dsh profile lacks a row the plugin disables, or when dsh lacks a service the bridge uses, instead of misbehaving later.
- An approval and question end-to-end test against real dsh runs when `DEEPSEEK_API_KEY` is set.
- `OVERVIEW.md` describes the plugin for the Paseo plugin registry, including the dsh subprocess and the environment variables it reads.
- Pushing a `vX.Y.Z` tag publishes to npm from GitHub Actions through npm Trusted Publishing.
- Tested with dsh `0.2.0-rc.2`: profile and handshake checks, catalogs and session list.

## 0.2.2

- Requires Paseo `>=0.11.0`. Paseo 0.8 to 0.10 users install `npm:paseo-dsh-direct@0.2.1`.
- The Paseo SDK types are pinned to `0.11.2`.
- `paseo-plugin.json` carries the name `DeepSeek Harness` and the icon `dsh.png`.
- The provider registers `status()`: Paseo shows whether dsh runs and, when it does not, the reason; a dsh on another version line stays available with the same line warning as the session timeline.
- The README's GitHub install uses `github:Jecvay/paseo-dsh-direct`.
- Tested with dsh `0.2.0-rc.2` (bridge handshake, model/preset catalogs, session list, and loading in a Paseo 0.11.2 Daemon). Real turns, tool calls, approvals, questions, `/compact`, `/plan` and resume were last run on dsh `0.2.0-rc.1`; see `docs/compatibility.md`.

## 0.2.1

- Published to npm as `paseo-dsh-direct`. Paseo's **Settings → Plugins → Install Plugin** now accepts `npm:paseo-dsh-direct` or the Git URL; the dsh `0.1` line is `npm:paseo-dsh-direct@dsh-0.1`.
- The Paseo build step runs `npm install --include=dev` instead of `npm ci`, because npm packages never contain `package-lock.json`.
- The README opens with the Settings install and why the plugin talks to dsh natively instead of through ACP.

## 0.2.0

- Targets dsh `0.2.*`; tested with dsh `0.2.0-rc.1`. For dsh `0.1.*`, install tag `v0.1.2`.
- dsh 0.2 needed no bridge or profile changes: the `web` template row ids, the four agent presets and the DSH services and events the bridge uses are the same as in 0.1. The bridge protocol version stays `1`.
- Fixed: tool approvals and user questions never reached Paseo and the turn kept waiting. The `web` template's `api-remotes` row forwards those requests to browser clients before the bridge sees them; the launcher now disables it along with the other browser-surface rows. `v0.1.2` has this bug under the `paseo` profile.
- dsh `0.2.0-rc.1` installs cleanly from npm (`npm install @deepseek-ai/dsh@0.2.0-rc.1`); see `docs/compatibility.md` for a mise install caveat.

## 0.1.3

- Fixed: tool approvals and user questions never reached Paseo and the turn stayed running. The `api-remotes` row of the web template forwarded both requests to browser clients ahead of the bridge; the plugin now disables it along with the other web surface rows.

## 0.1.2

- Fixed: 0.1.1 failed to load in Paseo because a server module imported `package.json`, which lies outside `client/`, `server/` and `shared/`. The plugin version is now generated into `server/generated-version.ts` by `npm run build`. Do not install the `v0.1.1` tag.
- Added a test that fails when a plugin module imports a file outside those three directories.

## 0.1.1

- Dropped the `@xmoon76/dsh-pi-tui` dependency; the plugin now runs its own `paseo` DSH profile instead of injecting into a pi-tui profile.
- Renamed the repository and plugin id to `paseo-dsh-direct`.
- The plugin's version now tracks the dsh version line (`major.minor`); a mismatched or unconfirmed dsh version shows a warning in the Paseo timeline instead of blocking the session.
