import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const DSH_PROVIDER_LABEL = "DeepSeek Harness";

export const DSH_PROVIDER_AUTHOR_LABEL = `${DSH_PROVIDER_LABEL} (Jecvay)`;

const providerNameState = z.object({ enabled: z.boolean(), custom: z.boolean() });
export type ProviderNameState = z.infer<typeof providerNameState>;

export const readProviderName = defineRpc({
  name: "provider-name.read",
  input: z.object({}),
  output: providerNameState,
});

export const setProviderName = defineRpc({
  name: "provider-name.set",
  input: z.object({ enabled: z.boolean() }),
  output: providerNameState,
});
