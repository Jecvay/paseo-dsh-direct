import { useRpc, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DSH_PROVIDER_AUTHOR_LABEL, readProviderName, setProviderName } from "../shared/provider-name.js";
import { settingsMessages } from "./settings-messages.js";
import SettingsSection from "./settings-section.js";

export default function ProviderNameSettings({ host, theme }: Pick<PluginSurfaceProps, "host" | "theme">) {
  const { t } = useTranslation(settingsMessages);
  const readName = useRpc(readProviderName);
  const writeName = useRpc(setProviderName);
  const cache = useQueryClient();
  const queryKey = ["paseo-dsh-direct", host.id, "provider-name"];
  const query = useQuery({ queryKey, queryFn: () => readName({}), retry: false });
  const save = useMutation({
    mutationFn: (enabled: boolean) => writeName({ enabled }),
    onSuccess: async (state) => {
      await cache.cancelQueries({ queryKey, exact: true });
      cache.setQueryData(queryKey, state);
    },
  });
  let hint = t("authorHint", { name: DSH_PROVIDER_AUTHOR_LABEL });
  if (query.isPending) hint = t("loadingName");
  if (query.data?.custom) hint = t("customName");

  return (
    <SettingsSection title={t("provider")} theme={theme}>
      <SettingsSwitch
        label={t("author")}
        hint={hint}
        value={query.data?.enabled ?? false}
        disabled={!query.data || query.data.custom || query.isFetching || query.isError || save.isPending}
        onValueChange={(enabled) => save.mutate(enabled)}
        error={query.isError ? t("readNameError") : save.isError ? t("saveNameError") : undefined}
      />
      {(query.isError || save.isError) && (
        <SettingsAction
          label={t("reloadName")}
          actionLabel={t("retry")}
          disabled={query.isFetching}
          onPress={() => { save.reset(); void query.refetch(); }}
        />
      )}
    </SettingsSection>
  );
}
