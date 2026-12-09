import {
  DEFAULT_RUNTIME_CONFIG,
  runtimeConfigFromDevEnv,
  type RuntimeConfig,
  type RuntimeConfigEnv,
  type RuntimeConfigResult,
} from "../shared/runtime-config";

export async function loadRuntimeConfig(options: {
  isDev: boolean;
  env: RuntimeConfigEnv;
}): Promise<RuntimeConfigResult> {
  if (!options.isDev) {
    return { ok: true, config: { ...DEFAULT_RUNTIME_CONFIG } };
  }

  try {
    return { ok: true, config: runtimeConfigFromDevEnv(options.env) };
  } catch (err) {
    return { ok: false, error: { message: errorMessage(err) } };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type { RuntimeConfig, RuntimeConfigResult };
