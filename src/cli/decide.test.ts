import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = path.join(PROJECT_ROOT, "dist", "cli", "decide.js");

function runCli(
  envFile: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(DECIDE_|GEMINI_|POLZA_|OPENROUTER_|POLZA_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY)/i.test(key)) {
      continue;
    }
    env[key] = value;
  }
  env["DECIDE_ENV_FILE"] = envFile;
  Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: "utf8",
    env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

test("CLI decide: встроенный дефолт google/gemini2 и просмотр матрицы", () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-cli-"));
  try {
    const envFile = path.join(root, "test.env");
    writeFileSync(envFile, "GEMINI_API_KEY=stub-key\n", "utf8");
    const result = runCli(envFile, ["--json", "--matrix"]);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      active_provider: string;
      default_provider: string;
      default_model: string;
      default_model_id: string;
      builtin_default: { provider: string; model: string; model_id: string };
      configured_providers: string[];
      providers: Array<{ provider: string; configured: boolean; env_key: string; is_default: boolean }>;
      capability_matrix: Record<string, Record<string, { modalities: string[] }>>;
      models: Array<{ provider: string; alias: string; capabilities: { modalities: string[] } }>;
    };
    assert.equal(parsed.active_provider, "google");
    assert.equal(parsed.default_provider, "google");
    assert.equal(parsed.default_model, "gemini2");
    assert.equal(parsed.default_model_id, "gemini-decision-2");
    assert.deepEqual(parsed.builtin_default, {
      provider: "google",
      model: "gemini2",
      model_id: "gemini-decision-2",
    });
    assert.deepEqual(parsed.configured_providers, ["google"]);
    assert.equal(parsed.providers.find((p) => p.provider === "polza")?.configured, false);
    assert.equal(parsed.models.length, 1);
    assert.deepEqual(parsed.models[0]?.capabilities.modalities, [
      "text",
      "image",
      "audio",
      "video",
      "pdf",
    ]);
    assert.equal(
      parsed.capability_matrix["openrouter"]?.["google/gemini-decision-2"]?.modalities.length,
      5,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI decide: --provider/--model переопределяют ENV и показывают настроенных провайдеров", () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-cli-override-"));
  try {
    const envFile = path.join(root, "test.env");
    writeFileSync(
      envFile,
      [
        "DECIDE_PROVIDER=google",
        "DECIDE_MODEL=gemini2",
        "GEMINI_API_KEY=stub-gemini",
        "OPENROUTER_API_KEY=stub-openrouter",
      ].join("\n") + "\n",
      "utf8",
    );
    const result = runCli(envFile, [
      "--provider=openrouter",
      "--model=gemini-decision-2",
      "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      active_provider: string;
      default_provider: string;
      default_model: string;
      default_model_id: string;
      configured_providers: string[];
      models: Array<{ provider: string; alias: string }>;
    };
    assert.equal(parsed.active_provider, "openrouter");
    assert.equal(parsed.default_provider, "openrouter");
    assert.equal(parsed.default_model, "gemini2");
    assert.equal(parsed.default_model_id, "google/gemini-decision-2");
    assert.deepEqual(parsed.configured_providers, ["openrouter", "google"]);
    assert.equal(
      parsed.models.some((m) => m.provider === "openrouter" && m.alias === "gemini2"),
      true,
    );

    const invalid = runCli(envFile, ["--provider=unknown"]);
    assert.equal(invalid.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
