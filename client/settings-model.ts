import type { DshSettingsValues } from "../shared/settings.js";

/** The three possible choices for the new-session Agent Teams default. */
export type AgentTeamsDefaultChoice = "profile" | "enabled" | "disabled";

/** Map a stored value to the select choice shown in plugin settings. */
export function agentTeamsDefaultChoice(
  value: DshSettingsValues["agentTeamsDefault"],
): AgentTeamsDefaultChoice {
  return value === undefined ? "profile" : value ? "enabled" : "disabled";
}

/**
 * Translate a select choice into a draft edit. `null` records an explicit
 * choice to follow the DSH profile default, distinct from an untouched field.
 */
export function agentTeamsDefaultEdit(
  choice: AgentTeamsDefaultChoice,
): boolean | null {
  return choice === "profile" ? null : choice === "enabled";
}

/** Apply a pending draft edit to the saved Agent Teams default. */
export function resolveAgentTeamsDefault(
  edit: boolean | null | undefined,
  saved: DshSettingsValues["agentTeamsDefault"],
): boolean | undefined {
  if (edit === undefined) return saved;
  return edit ?? undefined;
}
