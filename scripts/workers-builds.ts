// Deploy step for Cloudflare Workers Builds.
//
//   node scripts/workers-builds.ts production   (after the build command `npx cf build`)
//   node scripts/workers-builds.ts preview      (builds by itself)
//
// Both apply the files in migrations/ to the D1 database that the build bound,
// and deploy only if every migration succeeded. The database name comes from
// the Build Output, so it is always the one the deployed Worker will use. A
// database that does not exist yet is created first, so the first run works.
// See docs/deploy.md.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Target = "production" | "preview";

export interface CfResult {
  status: number;
  stdout: string;
}

/** Runs `cf` with the given arguments. `capture` returns stdout instead of printing it. */
export type CfRunner = (
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; capture?: boolean },
) => CfResult;

export interface DeployOptions {
  cf: CfRunner;
  /** Project root, holding `migrations/` and `.cloudflare/output/`. */
  root?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Environment variables through which `cf` reports Preview URLs to Workers Builds. */
export const REPORT_FILE_VARIABLES = [
  "WRANGLER_OUTPUT_FILE_PATH",
  "WRANGLER_OUTPUT_FILE_DIRECTORY",
] as const;

/** Set to `true` as a build variable to let Workers Builds show Preview URLs. */
export const REPORT_PREVIEW_URL_VARIABLE = "CANARY_REPORT_PREVIEW_URL";

interface BuildOutput {
  isPreview: boolean;
  database: { id?: string; name?: string };
}

/** Reads what the last `cf build` produced: its kind and the `DB` binding. */
export function readBuildOutput(root: string): BuildOutput {
  const outputDir = join(root, ".cloudflare", "output", "v1");
  const read = (file: string): unknown => {
    try {
      return JSON.parse(readFileSync(join(outputDir, file), "utf8"));
    } catch (error) {
      throw new Error(`No usable Build Output at ${outputDir}: run the build first.`, {
        cause: error,
      });
    }
  };
  const config = read("config.json") as { buildContext?: { isPreview?: unknown } };
  const worker = read(join("workers", "default", "worker.config.json")) as {
    env?: Record<string, { type?: unknown; id?: unknown; name?: unknown }>;
  };
  const binding = worker.env?.DB;
  if (binding?.type !== "d1") throw new Error("The Build Output has no D1 binding named DB.");
  const id = typeof binding.id === "string" && binding.id !== "" ? binding.id : undefined;
  const name = typeof binding.name === "string" && binding.name !== "" ? binding.name : undefined;
  if (!id && !name) throw new Error("The DB binding in the Build Output has neither an id nor a name.");
  return { isPreview: config.buildContext?.isPreview === true, database: { id, name } };
}

function check(result: CfResult, args: string[]): CfResult {
  if (result.status !== 0) {
    throw new Error(`cf ${args.join(" ")} failed with exit code ${result.status}.`);
  }
  return result;
}

function findDatabase(cf: CfRunner, name: string): string | undefined {
  const args = ["d1", "list", "--name", name, "--fields", "uuid,name"];
  const { stdout } = check(cf(args, { capture: true }), args);
  const parsed: unknown = JSON.parse(stdout);
  const list = Array.isArray(parsed) ? parsed : (parsed as { result?: unknown }).result;
  if (!Array.isArray(list)) throw new Error("cf d1 list returned no list.");
  // `--name` searches; only an exact match is this database.
  const match = list.find(
    (entry: { name?: unknown; uuid?: unknown }) => entry.name === name && typeof entry.uuid === "string",
  ) as { uuid: string } | undefined;
  return match?.uuid;
}

/** The ID of the database called `name`, created when it does not exist yet. */
export function resolveDatabase(cf: CfRunner, name: string, log: (message: string) => void): string {
  const existing = findDatabase(cf, name);
  if (existing) return existing;
  log(`D1 database "${name}" does not exist yet; creating it.`);
  const args = ["d1", "create", "--name", name];
  const created = cf(args, { capture: true });
  if (created.status === 0) {
    const parsed = JSON.parse(created.stdout) as { uuid?: unknown; result?: { uuid?: unknown } };
    const uuid = parsed.result?.uuid ?? parsed.uuid;
    if (typeof uuid === "string" && uuid !== "") return uuid;
  }
  // Another build may have created it at the same moment.
  const raced = findDatabase(cf, name);
  if (raced) return raced;
  throw new Error(`Could not create D1 database "${name}" (cf d1 create exit code ${created.status}).`);
}

/** The environment for `cf previews deploy`: without the report file, unless opted in. */
export function previewEnv(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; report: boolean } {
  const report = env[REPORT_PREVIEW_URL_VARIABLE] === "true";
  if (report) return { env, report };
  const quiet = { ...env };
  for (const name of REPORT_FILE_VARIABLES) delete quiet[name];
  return { env: quiet, report };
}

export function deploy(target: Target, options: DeployOptions): void {
  const { cf, root = ROOT, env = process.env, log = (message) => console.error(message) } = options;
  const isPreview = target === "preview";

  if (isPreview) {
    // `cf build` makes Preview Build Output when this flag is set; `cf
    // previews deploy` sets the same flag when it builds by itself.
    const args = ["build"];
    check(cf(args, { env: { ...env, CLOUDFLARE_PREVIEW_BUILD: "true" } }), args);
  }

  const output = readBuildOutput(root);
  if (output.isPreview !== isPreview) {
    throw new Error(
      `The Build Output is a ${output.isPreview ? "Preview" : "production"} build; refusing to deploy it as ${target}.`,
    );
  }

  const { id, name } = output.database;
  const databaseId = id ?? resolveDatabase(cf, name as string, log);
  log(`Applying migrations to D1 database "${name ?? databaseId}".`);
  const migrate = ["d1", "migrations", "apply", databaseId, "--dir", join(root, "migrations")];
  check(cf(migrate, { env }), migrate);

  if (!isPreview) {
    const args = ["deploy", "--prebuilt"];
    check(cf(args, { env }), args);
    return;
  }
  const preview = previewEnv(env);
  const args = ["previews", "deploy", "--prebuilt", ...(preview.report ? [] : ["--quiet"])];
  check(cf(args, { env: preview.env }), args);
  if (!preview.report) {
    log(`Preview deployed. Its URL is not reported here; find it under the Worker's Previews in the dashboard.`);
  }
}

/** Runs the project's own `cf`, never prompting: stdin is closed. */
export const runCf: CfRunner = (args, options = {}) => {
  const result = spawnSync(join(ROOT, "node_modules", ".bin", "cf"), args, {
    cwd: ROOT,
    env: options.env ?? process.env,
    stdio: ["ignore", options.capture ? "pipe" : "inherit", "inherit"],
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (target !== "production" && target !== "preview") {
    console.error("Usage: node scripts/workers-builds.ts production|preview");
    process.exit(2);
  }
  try {
    deploy(target, { cf: runCf });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
