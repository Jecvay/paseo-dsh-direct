import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { settingsMessages } from "./settings-messages.js";
import { ScrollView, SettingsAction, SettingsInput, SettingsRow, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import SettingsSection from "./settings-section.js";
import { useRef, useState } from "react";
import { DEFAULT_STARTUP_TIMEOUT_SECONDS, DSH_SETTINGS, MAX_STARTUP_TIMEOUT_SECONDS, type DshSettingsValues } from "../shared/settings.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import SubagentSettings from "./subagent-settings.js";
import ModelImportSettings from "./model-import.js";
import ProviderNameSettings from "./provider-name.js";
import {
  agentTeamsDefaultChoice,
  agentTeamsDefaultEdit,
  resolveAgentTeamsDefault,
  type AgentTeamsDefaultChoice,
} from "./settings-model.js";

type SettingsDraft = Pick<DshSettingsValues, "executable" | "profile" | "startupTimeoutSeconds"> & {
  /** `null` explicitly clears the saved value so new sessions follow the DSH profile. */
  agentTeamsDefault?: boolean | null;
};

function AgentTeamsDefaultSelect({
  label,
  hint,
  options,
  initial,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  options: readonly { label: string; value: AgentTeamsDefaultChoice }[];
  initial: AgentTeamsDefaultChoice;
  disabled: boolean;
  onChange(value: AgentTeamsDefaultChoice): void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <SettingsSelect
      label={label}
      hint={hint}
      value={value}
      options={options}
      disabled={disabled}
      onValueChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

/** Edits the dsh executable, profile, startup timeout and new-session Agent Teams default that the server reads. */
export default function DshSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const { t } = useTranslation(settingsMessages);
  const settings = useSettings(DSH_SETTINGS);
  const draftState = useRef<{ revision: string | undefined; edits: SettingsDraft }>({
    revision: undefined,
    edits: {},
  });

  if (settings.status === "loading") {
    return (
      <ScrollView>
        <SettingsSection title={t("connection")} theme={theme}>
          <SettingsRow label={t("loading")} />
        </SettingsSection>
      </ScrollView>
    );
  }
  if (settings.status === "error") {
    return (
      <ScrollView>
        <SettingsSection title={t("connection")} theme={theme}>
          <SettingsRow label={t("unavailable")} error={settings.error} />
          <SettingsAction label={t("load")} actionLabel={t("retry")} onPress={() => void settings.reload()} />
        </SettingsSection>
      </ScrollView>
    );
  }
  if (settings.status === "invalid") {
    return (
      <ScrollView>
        <SettingsSection title={t("connection")} theme={theme}>
          <SettingsRow label={t("invalid")} error={settings.error} hint={t("resetHint")} />
          <SettingsAction label={t("defaults")} actionLabel={t("reset")} onPress={() => void settings.reset()} disabled={settings.saving} />
        </SettingsSection>
      </ScrollView>
    );
  }

  const { revision, values } = settings;
  // Edits belong to the revision they were typed against; a new revision remounts the inputs, so drop them.
  if (draftState.current.revision !== revision) {
    draftState.current = { revision, edits: {} };
  }
  const draft = { current: draftState.current.edits };
  const save = () => {
    const agentTeamsDefault = resolveAgentTeamsDefault(
      draft.current.agentTeamsDefault,
      values.agentTeamsDefault,
    );
    void settings.save(
      {
        executable: draft.current.executable ?? values.executable ?? "",
        profile: draft.current.profile ?? values.profile ?? "",
        startupTimeoutSeconds: draft.current.startupTimeoutSeconds ?? values.startupTimeoutSeconds ?? "",
        ...(agentTeamsDefault !== undefined ? { agentTeamsDefault } : {}),
      },
      revision,
    );
  };

  return (
    <ScrollView>
      <ProviderNameSettings key={host.id} host={host} theme={theme} />
      <SettingsSection title={t("connection")} theme={theme}>
        <View style={{ padding: 16, gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
            {t("executable")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
            {t("executableHint")}
          </Text>
          <TextInput
            key={`executable-${revision}`}
            accessibilityLabel={t("executable")}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!settings.saving}
            defaultValue={values.executable ?? ""}
            placeholder="dsh"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              marginTop: 4, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8,
              backgroundColor: theme.colors.surface2, color: theme.colors.foreground,
              fontSize: theme.fontSize?.base ?? 14,
            }}
            onChangeText={(text) => { draft.current.executable = text; }}
          />
        </View>
        <SettingsInput
          key={`profile-${revision}`}
          label={t("profile")}
          hint={t("profileHint")}
          placeholder={DEFAULT_PROFILE}
          initialValue={values.profile ?? ""}
          onChangeText={(text) => {
            draft.current.profile = text;
          }}
          disabled={settings.saving}
        />
        <SettingsInput
          key={`startup-timeout-${revision}`}
          label={t("timeout")}
          hint={t("timeoutHint", {
            defaultSeconds: DEFAULT_STARTUP_TIMEOUT_SECONDS,
            maxSeconds: MAX_STARTUP_TIMEOUT_SECONDS,
          })}
          placeholder={String(DEFAULT_STARTUP_TIMEOUT_SECONDS)}
          initialValue={values.startupTimeoutSeconds ?? ""}
          onChangeText={(text) => {
            draft.current.startupTimeoutSeconds = text;
          }}
          disabled={settings.saving}
        />
      </SettingsSection>
      <SettingsSection title={t("agentTeams")} theme={theme}>
        <AgentTeamsDefaultSelect
          key={`agent-teams-${revision}`}
          label={t("agentTeamsDefault")}
          hint={t("agentTeamsDefaultHint")}
          initial={agentTeamsDefaultChoice(
            resolveAgentTeamsDefault(
              draft.current.agentTeamsDefault,
              values.agentTeamsDefault,
            ),
          )}
          options={[
            { label: t("agentTeamsProfile"), value: "profile" as const },
            { label: t("agentTeamsEnabled"), value: "enabled" as const },
            { label: t("agentTeamsDisabled"), value: "disabled" as const },
          ]}
          disabled={settings.saving}
          onChange={(choice) => {
            draft.current.agentTeamsDefault = agentTeamsDefaultEdit(choice);
          }}
        />
        <SettingsAction
          label={t("saveSettings")}
          hint={t("saveHint")}
          error={settings.saveError}
          actionLabel={settings.saving ? t("saving") : t("save")}
          onPress={save}
          disabled={settings.saving}
        />
      </SettingsSection>
      <ModelImportSettings key={`${host.id}:${revision}`} theme={theme} launchSaving={settings.saving} />
      <SubagentSettings theme={theme} launchRevision={revision} launchSaving={settings.saving} />
    </ScrollView>
  );
}
