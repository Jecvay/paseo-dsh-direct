import { DSH_PROVIDER_AUTHOR_LABEL, DSH_PROVIDER_LABEL, type ProviderNameState } from "../shared/provider-name.js";

const providerId = "dsh-pi";

type ConfigResult = { config: { providers: Record<string, { [key: string]: unknown }> } };
interface ProviderConfigApi {
  get(): Promise<ConfigResult>;
  patch(patch: { providers: Record<string, { label: string }> }): Promise<ConfigResult>;
}

function readState({ config }: ConfigResult): ProviderNameState {
  const override = config.providers[providerId];
  const label = override?.label;
  const custom = override?.extends !== undefined ||
    (label !== undefined && label !== DSH_PROVIDER_LABEL && label !== DSH_PROVIDER_AUTHOR_LABEL);
  return { enabled: !custom && label === DSH_PROVIDER_AUTHOR_LABEL, custom };
}

export async function getProviderName(config: ProviderConfigApi): Promise<ProviderNameState> {
  try {
    return readState(await config.get());
  } catch {
    throw new Error("Paseo could not read the provider name.");
  }
}

export async function updateProviderName(config: ProviderConfigApi, enabled: boolean): Promise<ProviderNameState> {
  const current = await getProviderName(config);
  if (current.custom || current.enabled === enabled) return current;
  try {
    return readState(await config.patch({
      providers: { [providerId]: { label: enabled ? DSH_PROVIDER_AUTHOR_LABEL : DSH_PROVIDER_LABEL } },
    }));
  } catch {
    throw new Error("Paseo could not save the provider name.");
  }
}
