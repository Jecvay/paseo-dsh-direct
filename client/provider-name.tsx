import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DSH_PROVIDER_AUTHOR_LABEL, readProviderName, setProviderName } from "../shared/provider-name.js";
import SettingsSection from "./settings-section.js";

export default function ProviderNameSettings({ host, theme }: Pick<PluginSurfaceProps, "host" | "theme">) {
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
  let hint = `开启后显示 ${DSH_PROVIDER_AUTHOR_LABEL}。`;
  if (query.isPending) hint = "正在读取当前名称…";
  if (query.data?.custom) hint = "此主机已自定义 Provider 配置。";

  return (
    <SettingsSection title="Provider" theme={theme}>
      <SettingsSwitch
        label="在 Provider 名称中显示插件作者"
        hint={hint}
        value={query.data?.enabled ?? false}
        disabled={!query.data || query.data.custom || query.isFetching || query.isError || save.isPending}
        onValueChange={(enabled) => save.mutate(enabled)}
        error={query.isError ? "无法读取 Provider 名称。" : save.isError ? "保存失败，请重新加载后再试。" : undefined}
      />
      {(query.isError || save.isError) && (
        <SettingsAction
          label="重新加载 Provider 名称"
          actionLabel="重试"
          disabled={query.isFetching}
          onPress={() => { save.reset(); void query.refetch(); }}
        />
      )}
    </SettingsSection>
  );
}
