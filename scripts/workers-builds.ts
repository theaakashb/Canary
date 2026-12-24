// Deploy step for Cloudflare Workers Builds.
//
//   node scripts/workers-builds.ts production   (after the build command `npx cf build`)
//   node scripts/workers-builds.ts preview      (builds by itself)
//
// Both find the D1 database the build binds (creating it on the first run),
// apply the files in migrations/ to it, write its ID into the Build Output and
// deploy only if every migration is recorded as applied. See docs/deploy.md.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Target = "production" | "preview";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_CONFIG = join(".cloudflare", "output", "v1", "workers", "default", "worker.config.json");

/** Environment variables through which `cf` reports Preview URLs to Workers Builds. */
const REPORT_FILE_VARIABLES = ["WRANGLER_OUTPUT_FILE_PATH", "WRANGLER_OUTPUT_FILE_DIRECTORY"];

interface D1Binding {
  type: "d1";
  id?: string;
  name?: string;
}

const log = (message: string) => console.error(message);

/**
 * What `cf deploy` would print about the home routes (see src/home-routes.ts):
 * the names of their bindings, the addresses and the service IDs.
 */
function homeValues(env: Record<string, { value?: unknown; id?: string }>): string[] {
  const home = Object.entries(env).filter(([name]) => name.startsWith("HOME_"));
  if (home.length === 0) return [];
  return ["HOME_", ...home.flatMap(([, { value, id }]) => [...Object.keys(value ?? {}), ...(id ? [id] : [])])];
}

/**
 * Runs the project's own `cf` with stdin closed, so it never prompts. Lines
 * with a text from `hide` are left out of the log.
 */
function cf(args: string[], options: { capture?: boolean; env?: NodeJS.ProcessEnv; hide?: string[] } = {}): Promise<string> {
  const hide = options.hide ?? [];
  return new Promise((resolve, reject) => {
    const child = spawn(join(ROOT, "node_modules", ".bin", "cf"), args, {
      cwd: ROOT,
      env: options.env ?? process.env,
      stdio: ["ignore", options.capture || hide.length > 0 ? "pipe" : "inherit", hide.length > 0 ? "pipe" : "inherit"],
    });
    let stdout = "";
    if (hide.length > 0) {
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream! }).on("line", (line) => {
          if (!hide.some((text) => line.includes(text))) log(line);
        });
      }
    } else child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`cf ${args.join(" ")} failed with exit code ${code}.`));
    });
  });
}

/** A JSON list printed by `cf`, either bare or in an API envelope. */
function parseList(stdout: string, command: string): unknown[] {
  const parsed: unknown = JSON.parse(stdout.trim() || "[]");
  const list = Array.isArray(parsed) ? parsed : (parsed as { result?: unknown }).result;
  if (!Array.isArray(list)) throw new Error(`${command} did not print a list.`);
  return list;
}

function readJson(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`No usable Build Output at ${path}: run the build first.`, { cause: error });
  }
}

async function findDatabase(name: string): Promise<string | undefined> {
  const stdout = await cf(["d1", "list", "--name", name, "--fields", "uuid,name"], { capture: true });
  // `--name` searches, so "canary" also finds "canary-preview": only an exact name counts.
  const match = parseList(stdout, "cf d1 list").find(
    (entry) => (entry as { name?: unknown }).name === name,
  ) as { uuid?: unknown } | undefined;
  return typeof match?.uuid === "string" && match.uuid !== "" ? match.uuid : undefined;
}

async function createDatabase(name: string): Promise<string> {
  log(`D1 database "${name}" does not exist yet; creating it.`);
  const parsed = JSON.parse(await cf(["d1", "create", "--name", name], { capture: true })) as {
    uuid?: unknown;
    result?: { uuid?: unknown };
  };
  const uuid = parsed.result?.uuid ?? parsed.uuid;
  if (typeof uuid !== "string" || uuid === "") throw new Error(`cf d1 create printed no ID for "${name}".`);
  return uuid;
}

/** The production database's ID, if it exists, from the config evaluated for production. */
async function productionDatabase(): Promise<{ id?: string; name?: string }> {
  const { default: config } = (await import(pathToFileURL(join(ROOT, "cloudflare.config.ts")).href)) as {
    default: (context: { isPreview: boolean; mode: string }) => { worker: { env: Record<string, D1Binding> } };
  };
  const binding = config({ isPreview: false, mode: "production" }).worker.env.DB;
  if (binding.id) return { id: binding.id, name: binding.name };
  return { id: binding.name ? await findDatabase(binding.name) : undefined, name: binding.name };
}

export async function deploy(target: Target): Promise<void> {
  const env = process.env;
  const isPreview = target === "preview";
  if (isPreview) {
    // With this flag `cf build` writes Preview Build Output; `cf previews
    // deploy` sets the same flag when it builds by itself.
    await cf(["build"], { env: { ...env, CLOUDFLARE_PREVIEW_BUILD: "true" } });
  }

  const outputDir = join(ROOT, ".cloudflare", "output", "v1");
  const buildContext = readJson(join(outputDir, "config.json")).buildContext as { isPreview?: unknown } | undefined;
  if ((buildContext?.isPreview === true) !== isPreview) {
    throw new Error(
      `The Build Output is a ${isPreview ? "production" : "Preview"} build; refusing to deploy it as ${target}.`,
    );
  }
  const workerConfigPath = join(ROOT, WORKER_CONFIG);
  const workerConfig = readJson(workerConfigPath) as { env?: Record<string, D1Binding> };
  const binding = workerConfig.env?.DB;
  if (binding?.type !== "d1" || (!binding.id && !binding.name)) {
    throw new Error("The Build Output has no D1 binding named DB.");
  }
  const name = binding.name ?? (binding.id as string);
  const id = binding.id ?? (await findDatabase(name)) ?? (await createDatabase(name));

  if (isPreview) {
    const production = await productionDatabase();
    if (production.id === id || (binding.name !== undefined && production.name === binding.name)) {
      throw new Error(`The Preview's database "${name}" is the production database; refusing to deploy.`);
    }
  }

  log(`Applying migrations to D1 database "${name}".`);
  const migrationsDir = join(ROOT, "migrations");
  await cf(["d1", "migrations", "apply", id, "--dir", migrationsDir], { env });
  // `apply` can exit 0 when D1 reports a statement as failed; trust only the record.
  const pending = parseList(
    await cf(["d1", "migrations", "list", id, "--dir", migrationsDir], { capture: true, env }),
    "cf d1 migrations list",
  );
  if (pending.length > 0) {
    throw new Error(`Migrations not applied: ${pending.map((entry) => JSON.stringify(entry)).join(", ")}.`);
  }

  // `cf previews deploy` drops a D1 binding that has a name but no ID, and
  // `cf deploy` would look the name up again: give both the ID. Production gets
  // the ID alone: after a secret is added in the dashboard, `cf deploy` takes
  // the name for a conflicting change and stops.
  workerConfig.env = { ...workerConfig.env, DB: isPreview ? { ...binding, id } : { type: "d1", id } };
  writeFileSync(workerConfigPath, JSON.stringify(workerConfig));

  if (!isPreview) {
    await cf(["deploy", "--prebuilt"], { env, hide: homeValues(workerConfig.env) });
    return;
  }
  // Without the report file Workers Builds gets no Preview URL to post on the
  // pull request, and --quiet leaves the result with the URL out of the log.
  const quiet = { ...env };
  for (const variable of REPORT_FILE_VARIABLES) delete quiet[variable];
  await cf(["previews", "deploy", "--prebuilt", "--quiet"], { env: quiet });
  log("Preview deployed. Find its URL under the Worker's Previews in the Cloudflare dashboard.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (target !== "production" && target !== "preview") {
    console.error("Usage: node scripts/workers-builds.ts production|preview");
    process.exit(2);
  }
  deploy(target).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
