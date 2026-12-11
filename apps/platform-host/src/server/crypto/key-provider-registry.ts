import {
  isProductionEnvironment,
  type KeyProvider,
  KeyProviderSecurityError,
  LocalKeyProvider,
} from "./key-provider";
import { openBaoKeyProviderFromEnv } from "./openbao-key-provider";

/**
 * Pluggable key providers (mirrors goliath_app.security.providers). openbao is the default,
 * local is development-only and refused in production, and deployments may register more.
 */
export type KeyProviderBuilder = (env: NodeJS.ProcessEnv) => KeyProvider;

type Registration = { builder: KeyProviderBuilder; productionAllowed: boolean; description: string };

const registry = new Map<string, Registration>();

export const DEFAULT_KEY_PROVIDER_KIND = "openbao";

export function registerKeyProvider(
  kind: string,
  builder: KeyProviderBuilder,
  options: { productionAllowed: boolean; description?: string; replace?: boolean },
): void {
  const key = kind.trim().toLowerCase();
  if (!key) throw new Error("provider kind is required");
  if (registry.has(key) && !options.replace) {
    throw new Error(`provider kind ${key} is already registered (pass replace: true to override)`);
  }
  if (key === "local" && options.productionAllowed) {
    throw new Error("the local provider can never be allowed in production");
  }
  registry.set(key, { builder, productionAllowed: options.productionAllowed, description: options.description ?? "" });
}

export function keyProviderKinds(): Record<string, { productionAllowed: boolean; description: string }> {
  return Object.fromEntries([...registry].map(([k, r]) => [k, { productionAllowed: r.productionAllowed, description: r.description }]));
}

/** GOLIATH_KEY_PROVIDER (default openbao). G8: production refuses kinds that are not production-allowed. */
export function keyProviderFromEnv(env: NodeJS.ProcessEnv = process.env, kind?: string): KeyProvider {
  const chosen = (kind ?? env.GOLIATH_KEY_PROVIDER ?? DEFAULT_KEY_PROVIDER_KIND).trim().toLowerCase();
  const reg = registry.get(chosen);
  if (!reg) {
    throw new KeyProviderSecurityError(`unknown key provider kind ${chosen}; registered: ${[...registry.keys()].sort().join(", ")}`);
  }
  if (isProductionEnvironment() && !reg.productionAllowed) {
    throw new KeyProviderSecurityError(`key provider ${chosen} is not allowed in production; configure OpenBao`);
  }
  return reg.builder(env);
}

registerKeyProvider(
  "local",
  (env) => {
    const file = (env.GOLIATH_LOCAL_KEK_FILE ?? "").trim();
    if (!file) throw new KeyProviderSecurityError("GOLIATH_LOCAL_KEK_FILE is required for the local provider");
    return new LocalKeyProvider(file);
  },
  { productionAllowed: false, description: "Filesystem KEK bundle (development and CI only)" },
);
registerKeyProvider("openbao", (env) => openBaoKeyProviderFromEnv(env), {
  productionAllowed: true,
  description: "OpenBao Transit (default)",
});
