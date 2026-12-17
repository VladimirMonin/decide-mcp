/**
 * CLI обзора конфигурации decide-core:
 * активный дефолт provider/model, настроенные провайдеры и capability-матрица.
 *
 * Иерархия выбора: CLI-флаги `--provider`/`--model` → ENV DECIDE_PROVIDER/
 * DECIDE_MODEL → `.env`/конфиг → встроенный дефолт google/gemini2
 * (provider model ID `gemini-decision-2`). Платных вызовов нет.
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  loadEnvFile,
  parseConfig,
  type AppConfig,
} from "../core/config.js";
import { DecisionEngine } from "../core/engine.js";

const USAGE = `Usage: node dist/cli/decide.js [options]

  --provider=polza|openrouter|google   выбрать провайдера (переопределяет ENV)
  --model=<alias|model-id>             выбрать модель (переопределяет ENV; напр. gemini2 или gemini-decision-2)
  --matrix                             показать полную capability-матрицу (по умолчанию — для настроенных провайдеров)
  --json                               вывести машинночитаемый JSON
  --help                               эта справка

Встроенный дефолт: provider=google, model=gemini2 (provider model ID gemini-decision-2).
Платных вызовов нет.`;

function applyOverrides(
  env: NodeJS.ProcessEnv,
  provider: string | undefined,
  model: string | undefined,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  if (provider !== undefined) next["DECIDE_PROVIDER"] = provider;
  if (model !== undefined) next["DECIDE_MODEL"] = model;
  return next;
}

export interface DecideCliOutput {
  active_provider: string;
  default_provider: string;
  default_model: string;
  default_model_id: string | null;
  builtin_default: {
    provider: string;
    model: string;
    model_id: string | null;
  };
  configured_providers: string[];
  providers: Array<{
    provider: string;
    configured: boolean;
    env_key: string;
    is_default: boolean;
  }>;
  capability_matrix: Record<string, Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
}

function formatCapabilities(model: Record<string, unknown>): string {
  const capabilities = model["capabilities"] as
    | {
        modalities?: string[];
        resolutionsByModality?: Record<string, string[]>;
        features?: Record<string, boolean>;
      }
    | undefined;
  if (capabilities === undefined) return "";
  const modalities = (capabilities.modalities ?? []).join(",");
  const resolutions = Object.entries(capabilities.resolutionsByModality ?? {})
    .filter(([, values]) => values.length > 0)
    .map(([modality, values]) => `${modality}=${values.join("|")}`)
    .join(", ");
  const features = Object.entries(capabilities.features ?? {})
    .map(([name, enabled]) => `${name}=${enabled}`)
    .join(", ");
  return `modalities=[${modalities}] resolutions={${resolutions}} features={${features}}`;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: {
    provider?: string;
    model?: string;
    matrix?: boolean;
    json?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        matrix: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    console.error((error as Error).message);
    console.error(USAGE);
    return 2;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  try {
    const envFile = process.env["DECIDE_ENV_FILE"];
    if (envFile === undefined || envFile.length === 0) {
      loadEnvFile();
    } else {
      loadEnvFile(envFile);
    }
    const env = applyOverrides(process.env, values.provider, values.model);
    const config: AppConfig = parseConfig(env);
    const engine = new DecisionEngine({ config });
    const models = engine.listModels();
    engine.close();

    const output: DecideCliOutput = {
      active_provider: models.active_provider,
      default_provider: models.default_provider,
      default_model: models.default_model,
      default_model_id: models.default_model_id,
      builtin_default: models.builtin_default,
      configured_providers: models.configured_providers,
      providers: models.providers,
      capability_matrix: values.matrix
        ? models.capability_matrix
        : Object.fromEntries(
            models.configured_providers.map((provider) => [
              provider,
              models.capability_matrix[provider] ?? {},
            ]),
          ),
      models: models.models as unknown as Array<Record<string, unknown>>,
    };

    if (values.json) {
      console.log(JSON.stringify(output, null, 2));
      return 0;
    }

    console.log(
      `decide-core · default=${output.default_provider}/${output.default_model_id ?? output.default_model} (alias ${output.default_model}) · builtin=${output.builtin_default.provider}/${output.builtin_default.model_id}`,
    );
    console.log("\nПровайдеры:");
    for (const provider of output.providers) {
      console.log(
        `  ${provider.configured ? "OK  " : "OFF "} ${provider.provider}${provider.is_default ? " (default)" : ""} · env ${provider.env_key}`,
      );
    }
    console.log("\nМодели настроенных провайдеров:");
    for (const model of output.models) {
      console.log(
        `  ${String(model["provider"])} / ${String(model["provider_model_id"])} (${String(model["alias"])}) · media=${String(model["supports_media"])}`,
      );
      console.log(`    ${formatCapabilities(model)}`);
    }
    console.log("\nCapability-матрица:");
    for (const [provider, entries] of Object.entries(output.capability_matrix)) {
      for (const [modelId, capability] of Object.entries(entries)) {
        console.log(`  ${provider} / ${modelId}`);
        console.log(`    ${formatCapabilities({ capabilities: capability })}`);
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
