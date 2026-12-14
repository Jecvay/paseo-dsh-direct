import { useTranslation, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsInput, SettingsRow, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { modelMessages } from "./model-messages.js";
import SettingsSection from "./settings-section.js";
import {
  readSubagentSettings,
  saveSubagentSettings,
  subagentRouteKey,
  type SubagentRoute,
  type SubagentSelection,
  type SubagentSettingsView,
  type SubagentSettingsSave,
} from "../shared/subagent-settings.js";

type Draft = {
  view: SubagentSettingsView;
  selection: SubagentSelection;
  launchRevision: string;
};
type ModelRow = SubagentRoute & { name: string; providerName: string; available: boolean };

function sameSelection(left: SubagentSelection, right: SubagentSelection): boolean {
  const keys = new Set(left.allowedModels.map(subagentRouteKey));
  return left.enabled === right.enabled && keys.size === right.allowedModels.length &&
    right.allowedModels.every((model) => keys.has(subagentRouteKey(model)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps edits tied to the exact profile and revision returned by the daemon. */
export default function SubagentSettings({ theme, launchRevision, launchSaving }: {
  theme: PluginSurfaceProps["theme"];
  launchRevision: string;
  launchSaving: boolean;
}) {
  const { t } = useTranslation(modelMessages);
  const readSettings = useRpc(readSubagentSettings);
  const saveSettings = useRpc(saveSubagentSettings);
  const queryClient = useQueryClient();
  const queryKey = ["dsh-subagent-settings", launchRevision];
  const query = useQuery({
    queryKey,
    queryFn: () => readSettings({}),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [search, setSearch] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const dirty = draft !== null && !sameSelection(draft.selection, draft.view.selection);
  // A background read or a saved launch-setting change must never replace pending edits.
  const activeDraft = dirty ? draft : null;
  const view = activeDraft?.view ?? query.data;
  const selection = activeDraft?.selection ?? view?.selection;
  const launchChanged = activeDraft !== null && activeDraft.launchRevision !== launchRevision;
  const save = useMutation({
    mutationFn: ({ input }: { input: SubagentSettingsSave; launchRevision: string }) => saveSettings(input),
    onSuccess: (saved, submitted) => {
      queryClient.setQueryData(["dsh-subagent-settings", submitted.launchRevision], saved);
      setDraft(null);
    },
  });
  const saveError = save.error ? errorMessage(save.error) : undefined;
  const conflict = saveError !== undefined && /changed|conflict|revision|stale/i.test(saveError);
  const busy = save.isPending || query.isFetching || launchSaving;

  const refresh = () => {
    if (dirty || busy) return;
    save.reset();
    void query.refetch();
  };
  const discardAndRefresh = () => {
    if (busy) return;
    setDraft(null);
    save.reset();
    void query.refetch();
  };
  const edit = (next: SubagentSelection) => {
    if (!view || busy) return;
    // Keep a conflict visible until the user explicitly discards and refreshes.
    if (!conflict) save.reset();
    setDraft({
      view,
      selection: next,
      launchRevision: activeDraft?.launchRevision ?? launchRevision,
    });
  };

  if (!view || !selection) {
    return (
      <SettingsSection theme={theme} title={t("subagents")}>
        <SettingsRow
          label={query.isError ? t("loadError") : t("loading")}
          error={query.isError ? errorMessage(query.error) : undefined}
        />
        {query.isError && <SettingsAction label={t("refreshModels")} actionLabel={t("retry")} onPress={refresh} disabled={busy} />}
      </SettingsSection>
    );
  }

  const summary = t("summary", { selected: selection.allowedModels.length, available: view.models.length });
  const selectedKeys = new Set(selection.allowedModels.map(subagentRouteKey));
  const models = new Map<string, ModelRow>(view.models.map((model) => [
    subagentRouteKey(model), { ...model, available: true },
  ]));
  // Keep missing saved rows visible even after unchecking, until Save or Discard.
  for (const route of [...view.selection.allowedModels, ...selection.allowedModels]) {
    const key = subagentRouteKey(route);
    if (!models.has(key)) {
      models.set(key, { ...route, name: route.model, providerName: route.provider, available: false });
    }
  }
  const term = search.trim().toLocaleLowerCase();
  const groups = new Map<string, { name: string; rows: ModelRow[] }>();
  for (const model of models.values()) {
    if (term && ![model.name, model.model, model.provider, model.providerName]
      .some((value) => value.toLocaleLowerCase().includes(term))) continue;
    const group = groups.get(model.provider) ?? { name: model.providerName, rows: [] };
    group.rows.push(model);
    groups.set(model.provider, group);
  }
  const missingCount = selection.allowedModels.filter((route) => !models.get(subagentRouteKey(route))?.available).length;
  const emptyEnabled = selection.enabled && selection.allowedModels.length === 0;
  const toggle = (model: SubagentRoute, checked: boolean) => {
    const key = subagentRouteKey(model);
    const remaining = selection.allowedModels.filter((route) => subagentRouteKey(route) !== key);
    edit({ ...selection, allowedModels: checked ? [...remaining, { provider: model.provider, model: model.model }] : remaining });
  };
  const selectAvailable = () => {
    const routes = new Map(selection.allowedModels.map((route) => [subagentRouteKey(route), route]));
    for (const model of view.models) {
      routes.set(subagentRouteKey(model), { provider: model.provider, model: model.model });
    }
    edit({ ...selection, allowedModels: [...routes.values()] });
  };

  // Older clients expose the same UI module without Modal; keep their inline editor.
  const hasModal = typeof Modal !== "undefined" && Modal.Content != null;
  const feedback = [
    conflict && (
      <SettingsRow key="conflict" label={t("conflict")} hint={t("reloadHint")} />
    ),
    query.isError && (
      <SettingsRow key="refresh" label={t("refreshError")} error={errorMessage(query.error)} hint={dirty ? t("reloadHint") : t("previous")} />
    ),
    launchChanged && (
      <SettingsRow key="connection" label={t("connectionChanged")} error={t("oldConnection")} />
    ),
    !view.supported && (
      <SettingsRow key="unsupported"
        label={t("unsupported")}
        hint={t("profileHint")}
      />
    ),
    view.failedProviders.length > 0 && (
      <SettingsRow key="providers"
        label={t("failed")}
        hint={`${view.failedProviders.join(", ")} · ${t("kept")}`}
      />
    ),
    view.supported && !view.initialized && (
      <SettingsRow key="selection" label={t("noSelection")} hint={t("choose")} />
    ),
    missingCount > 0 && (
      <SettingsRow key="missing" label={t("missing", { total: missingCount })} hint={t("keepMissing")} />
    ),
  ];
  const editor = (
    <>
      <SettingsSection theme={theme} title={t("selection")}>
        <SettingsRow
          label={`${summary} · ${t("profile", { profile: view.profile })}`}
          hint={t("closeHint")}
          error={emptyEnabled ? t("empty") : undefined}
        />
        {feedback}
      </SettingsSection>
      <SettingsSection theme={theme} title={t("modelSelection")}>
        <SettingsSwitch
          label={t("useSelected")}
          hint={t("delegate")}
          value={selection.enabled}
          onValueChange={(enabled) => edit({ ...selection, enabled })}
          disabled={busy || !view.supported}
        />
        <SettingsInput label={t("search")} placeholder={t("searchHint")} initialValue={search} onChangeText={setSearch} />
      </SettingsSection>
      {[...groups].sort(([left], [right]) => left.localeCompare(right)).map(([provider, group]) => (
        <SettingsSection theme={theme} key={provider} title={`${group.name} (${group.rows.filter((model) => selectedKeys.has(subagentRouteKey(model))).length}/${group.rows.length}${term ? ` · ${t("matches")}` : ""})`}>
          {group.rows.sort((left, right) => left.name.localeCompare(right.name) || left.model.localeCompare(right.model)).map((model) => (
            <SettingsSwitch
              key={subagentRouteKey(model)}
              label={model.name}
              hint={!model.available ? t("absent") : model.name !== model.model ? model.model : undefined}
              value={selectedKeys.has(subagentRouteKey(model))}
              onValueChange={(checked) => toggle(model, checked)}
              disabled={busy || !view.supported}
            />
          ))}
        </SettingsSection>
      ))}
      {view.supported && groups.size === 0 && (
        <SettingsSection theme={theme} title={t("models")}>
          <SettingsRow label={term ? t("noMatches") : t("none")} hint={term ? t("trySearch") : t("checkProviders")} />
        </SettingsSection>
      )}
      <SettingsSection theme={theme} title={t("all")}>
        <SettingsAction
          label={t("available")}
          hint={t("includeHidden")}
          actionLabel={t("selectAll")}
          onPress={selectAvailable}
          disabled={busy || !view.supported || view.models.length === 0 || view.models.every((model) => selectedKeys.has(subagentRouteKey(model)))}
        />
        <SettingsAction label={t("selected")} hint={t("clearHint")} actionLabel={t("clear")} onPress={() => edit({ ...selection, allowedModels: [] })} disabled={busy || !view.supported || selectedKeys.size === 0} />
        <SettingsAction
          label={query.isFetching ? t("refreshing") : t("refreshModels")}
          hint={dirty ? t("finishEdits") : undefined}
          actionLabel={query.isError ? t("retry") : t("refresh")}
          onPress={refresh}
          disabled={busy || dirty}
        />
      </SettingsSection>
      <SettingsSection theme={theme} title={t("changes")}>
        <SettingsAction
          label={save.isSuccess ? t("saved") : t("saveSelection")}
          hint={t("saveHint")}
          error={saveError}
          actionLabel={save.isPending ? t("saving") : t("save")}
          onPress={() => {
            if (!dirty || busy || emptyEnabled || conflict || launchChanged || !view.supported || query.isError) return;
            save.mutate({ input: { profile: view.profile, revision: view.revision, selection }, launchRevision });
          }}
          disabled={!dirty || busy || emptyEnabled || conflict || launchChanged || !view.supported || query.isError}
        />
        <SettingsAction label={t("reload")} hint={t("discardHint")} actionLabel={t("discard")} onPress={discardAndRefresh} disabled={busy || (!dirty && !save.isError)} />
      </SettingsSection>
    </>
  );

  return (
    <>
      <SettingsSection theme={theme} title={t("subagents")}>
        <SettingsAction
          label={[selection.enabled ? t("enabled") : t("disabled"), save.isPending ? t("saving") : dirty ? t("unsaved") : null].filter(Boolean).join(" · ")}
          hint={summary}
          actionLabel={!hasModal && editorOpen ? t("close") : t("edit")}
          onPress={() => setEditorOpen((value) => hasModal || !value)}
          error={emptyEnabled ? t("empty") : saveError}
        />
        {feedback}
      </SettingsSection>
      {hasModal ? (
        <Modal title={t("title")} open={editorOpen} onOpenChange={setEditorOpen}>
          <Modal.Content>{editor}</Modal.Content>
        </Modal>
      ) : editorOpen ? editor : null}
    </>
  );
}
