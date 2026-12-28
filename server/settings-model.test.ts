import assert from "node:assert/strict";
import test from "node:test";
import {
  agentTeamsDefaultChoice,
  agentTeamsDefaultEdit,
  resolveAgentTeamsDefault,
} from "../client/settings-model.js";

test("Agent Teams default keeps profile, enabled and disabled distinct", () => {
  assert.equal(agentTeamsDefaultChoice(undefined), "profile");
  assert.equal(agentTeamsDefaultChoice(true), "enabled");
  assert.equal(agentTeamsDefaultChoice(false), "disabled");
  assert.equal(agentTeamsDefaultEdit("profile"), null);
  assert.equal(agentTeamsDefaultEdit("enabled"), true);
  assert.equal(agentTeamsDefaultEdit("disabled"), false);
});

test("saving settings preserves or clears the Agent Teams default only when edited", () => {
  assert.equal(resolveAgentTeamsDefault(undefined, undefined), undefined);
  assert.equal(resolveAgentTeamsDefault(undefined, true), true);
  assert.equal(resolveAgentTeamsDefault(undefined, false), false);
  assert.equal(resolveAgentTeamsDefault(null, true), undefined);
  assert.equal(resolveAgentTeamsDefault(false, true), false);
  assert.equal(resolveAgentTeamsDefault(true, false), true);
});
