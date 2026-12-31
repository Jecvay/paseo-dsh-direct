import { useRpc, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsRow, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import {
  applyModelImport,
  previewModelImport,
  refreshModelImport,
  type ModelImportProvider,
} from "../shared/model-import.js";
import { importMessages } from "./import-messages.js";
import {
  buildImportSelection,
  importErrorKind,
  isProviderImportable,
  toggleModel,
  toggleProvider,
  type ImportSelectionState,
} from "./import-model.js";
import SettingsSection from "./settings-section.js";

const providerStatus = {
  new: "statusNew",
  update: "statusUpdate",
  conflict: "statusConflict",
  imported: "statusImported",
  unsupported: "statusUnsupported",
} as const;

const credentialStatus = {
  configured: "credentialConfigured",
  missing: "credentialMissing",
  "stored-login": "credentialStoredLogin",
  none: "credentialNone",
  unknown: "credentialUnknown",
} as const;

function displayName({ id, name }: { id: string; name: string }): string {
  return name !== id ? `${name} (${id})` : id;
}

export default function ModelImportSettings({ theme, launchSaving }: {
  theme: PluginSurfaceProps["theme"];
  launchSaving: boolean;
}) {
  const { t } = useTranslation(importMessages);
  const previewRpc = useRpc(previewModelImport);
  const applyRpc = useRpc(applyModelImport);
  const refreshRpc = useRpc(refreshModelImport);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<ImportSelectionState>(() => new Map());
  const preview = useMutation({ mutationFn: () => previewRpc({}), networkMode: "always", retry: false });
  const apply = useMutation({ mutationFn: applyRpc, networkMode: "always", retry: false });
  const refresh = useMutation({ mutationFn: () => refreshRpc({}), networkMode: "always", retry: false });

  const view = preview.data;
  const result = apply.data;
  const hasModal = typeof Modal !== "undefined" && Modal.Content != null;
  const busy = launchSaving || preview.isPending || apply.isPending || refresh.isPending;
  const previewError = preview.isError ? t("loadError") : undefined;
  const applyError = apply.isError ? t(`${importErrorKind(apply.error)}Error`) : undefined;
  const hasProviders = view?.supported && view.sourceAvailable && view.providers.length > 0;
  const selection = hasProviders ? buildImportSelection(view, draft) : [];
  const canSubmit = !busy && !apply.isError && selection.length > 0;

  const loadPreview = () => {
    if (busy) return;
    setDraft(new Map());
    apply.reset();
    refresh.reset();
    setEditorOpen(true);
    preview.mutate();
  };

  const submit = () => {
    if (!view || !canSubmit) return;
    apply.mutate({ profile: view.profile, revision: view.revision, selection }, {
      onSuccess: (saved) => {
        preview.reset();
        setDraft(new Map());
        setEditorOpen(false);
        if (saved.changed) refresh.mutate();
      },
    });
  };

  const providerSection = (provider: ModelImportProvider) => {
    const importable = isProviderImportable(provider);
    const unavailable = !importable && provider.status !== "imported";
    const models = draft.get(provider.id);
    return (
      <SettingsSection key={provider.id} title={displayName(provider)} theme={theme}>
        <SettingsRow
          label={t(unavailable ? "statusUnsupported" : providerStatus[provider.status])}
          hint={unavailable ? provider.reason : undefined}
        />
        {!unavailable && (
          <SettingsRow
            label={t(credentialStatus[provider.credential.status])}
            hint={[provider.api, provider.endpoint].filter(Boolean).join(" · ") || undefined}
          />
        )}
        {importable && provider.extraFields.length > 0 && (
          <SettingsRow label={t("extraFields", { fields: provider.extraFields.join(", ") })} />
        )}
        {importable && provider.hasCatalogModels && (
          <SettingsSwitch
            label={t("providerSwitch")}
            hint={t("catalogRoute")}
            value={models !== undefined}
            disabled={busy || apply.isError}
            onValueChange={(selected) => setDraft((current) => toggleProvider(provider, current, selected))}
          />
        )}
        {!unavailable && !provider.hasCatalogModels && provider.models.map((model) => (
          model.status === "same" ? (
            <SettingsRow key={model.id} label={displayName(model)} hint={t("modelSame")} />
          ) : (
            <SettingsSwitch
              key={model.id}
              label={model.status === "conflict" ? t("replaceModel", { model: displayName(model) }) : displayName(model)}
              hint={model.status === "conflict" ? t("modelConflict") : t("modelNew")}
              value={models?.includes(model.id) ?? false}
              disabled={!importable || busy || apply.isError}
              onValueChange={(selected) => setDraft((current) => toggleModel(provider, current, model.id, selected))}
            />
          )
        ))}
      </SettingsSection>
    );
  };

  const reloadAction = (
    <SettingsAction
      label={t("sourceModels")}
      error={previewError ?? applyError}
      actionLabel={preview.isPending ? t("loading") : t("reloadPreview")}
      onPress={loadPreview}
      disabled={busy}
    />
  );
  const refreshAction = (
    <SettingsAction
      label={t("refreshCatalog")}
      error={refresh.isError ? t(result?.changed ? "refreshFailed" : "catalogUnavailable") : undefined}
      actionLabel={refresh.isError ? t("retry") : t("refresh")}
      onPress={() => { if (!busy) refresh.mutate(); }}
      disabled={busy}
    />
  );
  const editor = (
    <>
      <SettingsSection title={view?.profile ? t("targetProfile", { profile: view.profile }) : t("review")} theme={theme}>
        {hasProviders ? <SettingsRow label={t("hotReload")} /> : (
          <>
            {view && !view.supported && <SettingsRow label={t("unavailable")} hint={view.reason} />}
            {view?.supported && (
              <SettingsRow label={t("noProviders")} hint={view.sourceReason ?? t("noProvidersHint")} />
            )}
            {reloadAction}
          </>
        )}
      </SettingsSection>
      {hasProviders && (
        <>
          {view.providers.map(providerSection)}
          <SettingsSection title={t("changes")} theme={theme}>
            <SettingsAction
              label={t("selectedSummary", {
                providers: selection.length,
                models: selection.reduce((total, item) => total + (item.models?.length ?? 0), 0),
              })}
              hint={selection.length === 0 ? t("noSelection") : undefined}
              actionLabel={apply.isPending ? t("applying") : t("apply")}
              onPress={submit}
              disabled={!canSubmit}
            />
            {reloadAction}
            {apply.isError && refreshAction}
          </SettingsSection>
        </>
      )}
    </>
  );

  return (
    <>
      <SettingsSection title={t("section")} theme={theme}>
        <SettingsAction
          label={t("sourceModels")}
          hint={t("intro")}
          actionLabel={t(editorOpen && !hasModal ? "close" : "review")}
          onPress={editorOpen && !hasModal ? () => setEditorOpen(false) : loadPreview}
          disabled={busy && (hasModal || !editorOpen)}
        />
        {result && (
          <SettingsRow label={result.changed
            ? t("importedSummary", {
                providers: result.addedProviders + result.updatedProviders,
                models: result.addedModels + result.replacedModels,
              })
            : t("noChanges")}
          />
        )}
        {refreshAction}
      </SettingsSection>
      {hasModal ? (
        <Modal title={t("section")} open={editorOpen} onOpenChange={setEditorOpen}>
          <Modal.Content>{editor}</Modal.Content>
        </Modal>
      ) : editorOpen ? editor : null}
    </>
  );
}
