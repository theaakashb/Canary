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
import { stripVTControlCharacters } from "node:util";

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
 * What `cf deploy` would print about the home routes of this build (see
 * src/home-routes.ts): the names of their bindings, the addresses and the
 * service IDs.
 */
function homeValues(env: Record<string, { value?: unknown; id?: string }>): string[] {
  const home = Object.entries(env).filter(([name]) => name.startsWith("HOME_"));
  return ["HOME_", ...home.flatMap(([, { value, id }]) => [...Object.keys(value ?? {}), ...(id ? [id] : [])])];
}

/**
 * Runs the project's own `cf` with stdin closed, so it never prompts. With
 * `onLine`, every line it prints goes there instead of to the log.
 */
function cf(args: string[], options: { capture?: boolean; env?: NodeJS.ProcessEnv; onLine?: (line: string) => void } = {}): Promise<string> {
  const { onLine } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(join(ROOT, "node_modules", ".bin", "cf"), args, {
      cwd: ROOT,
      env: options.env ?? process.env,
      stdio: ["ignore", options.capture || onLine ? "pipe" : "inherit", onLine ? "pipe" : "inherit"],
    });
    let stdout = "";
    if (onLine) {
      for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream! }).on("line", onLine);
    } else child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`cf ${args.join(" ")} failed with exit code ${code}.`));
    });
  });
}

/**
 * Reads the comparison `cf deploy` prints when the Worker was last changed in
 * the dashboard: which settings that come from build variables it touches (the
 * home routes and, for the Worker called `name`, the placement; `placed` when
 * this build has one), and the names of all other settings the deploy would
 * change or remove. `cf` stops for those.
 */
function readComparison(lines: string[], placed: boolean, name: string): { ours: string[]; others: string[] } {
  let home = false;
  let placement = false;
  const removes = (text: string): boolean => lines.some((line) => line.startsWith("│  -") && line.slice(4).trim() === text);
  // A binding to itself shows that PLACEMENT_REGION was set before; without it a placement was chosen by hand.
  const ourPlacement = placed || (removes('binding: "SELF"') && removes(`service: "${name}"`));
  // What the build writes, and the environment Cloudflare may add to it. Anything else was set by hand.
  const written = ['binding: "SELF"', `service: "${name}"`, 'environment: "production"', `SELF_NAME: "${name}"`];
  const others = new Set<string>();
  let section = "";
  let variable = "";
  for (const line of lines) {
    // "│  -    NAME: value": a sign, the indent (2 for a setting, 4 for what is in it), a name.
    const [, sign, indent, key, value] = /^│ {2}([ +~-])( *)(?:([^\s:]+):)?(.*)$/.exec(line) ?? [];
    if (key !== undefined && indent.length === 2) [section, variable] = [key, ""];
    if (key !== undefined && indent.length === 4) variable = key;
    const isHome = section === "vpc_services" || (section === "vars" && variable === "HOME_ROUTES");
    home ||= isHome;
    const isPlacement = ourPlacement && (section === "placement" || section === "services" || (section === "vars" && variable === "SELF_NAME"));
    placement ||= isPlacement;
    if (sign !== "-") continue;
    if (section === "vpc_services") {
      // This config has no VPC services but the home routes: any other one was added by hand.
      if (key === "binding" && !value.startsWith(' "HOME_')) others.add(value.trim());
    } else if (isPlacement) {
      if (section === "placement" ? value.trim() === '"smart"' : key !== undefined && indent.length > 2 && !written.includes(`${key}:${value}`)) {
        others.add(key === "binding" ? value.trim() : section === "vars" ? variable : section);
      }
    } else if (!isHome) others.add(section === "vars" && variable !== "" ? variable : section);
  }
  return { ours: [...(home ? ["the home routes"] : []), ...(placement ? ["the placement"] : [])], others: [...others] };
}

/**
 * Deploys the Build Output to production. The log never shows an address or a
 * service ID of a home route, neither of this build nor of the Worker that is
 * live. When the Worker was last changed in the dashboard, `cf deploy` stops
 * for every setting that differs. The home routes and the placement come from
 * the build alone, so a difference in nothing else is deployed over.
 */
async function deployProduction(env: NodeJS.ProcessEnv, hide: string[], placed: boolean, name: string): Promise<void> {
  let differs = "";
  /** False when `cf` stopped only because of what comes from the build alone. */
  const run = async (args: string[]): Promise<boolean> => {
    const comparison: string[] = [];
    let comparing = false;
    let leftOut = false;
    try {
      await cf(["deploy", "--prebuilt", ...args], {
        env,
        onLine: (raw) => {
          const line = stripVTControlCharacters(raw);
          if (line.includes("Uploading the Worker will override")) comparing = false;
          if (comparing) comparison.push(line);
          else if (!hide.some((text) => line.includes(text))) {
            leftOut = false;
            log(raw);
          } else if (!leftOut) {
            // Once for a run of them, so that an error there is not silent.
            leftOut = true;
            log("(Left out of this log: text about a home route.)");
          }
          if (line.includes("differs from the remote configuration")) comparing = true;
        },
      });
      return true;
    } catch (error) {
      if (comparison.length === 0) throw error;
      const { ours, others } = readComparison(comparison, placed, name);
      differs = ours.join(" and ");
      if (ours.length === 0) comparison.forEach(log);
      else if (others.length > 0) log(`Settings that differ, besides ${differs}: ${others.join(", ")}.`);
      if (ours.length === 0 || others.length > 0 || args.length > 0) throw error;
      return false;
    }
  };
  if (await run([])) return;
  log(`The Worker that is live differs only in ${differs}. Deploying over that.`);
  await run(["--force"]);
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
    // Previews get no home routes and no placement, so a broken value must not
    // stop one. Without this, reading the production database below would parse it.
    delete env.HOME_ROUTES;
    delete env.PLACEMENT_REGION;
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
  const workerConfig = readJson(workerConfigPath) as { name?: string; env?: Record<string, D1Binding> };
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
  // Workers Builds deploys to the Worker it is connected to, whatever the config calls it, and `cf` leaves
  // the binding to itself as it was built: a placed tick would then run in another Worker, or in none.
  const worker = env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME || String(workerConfig.name);
  const placed = "SELF" in workerConfig.env;
  if (placed) Object.assign(workerConfig.env, { SELF: { type: "worker", worker }, SELF_NAME: { type: "text", value: worker } });
  writeFileSync(workerConfigPath, JSON.stringify(workerConfig));

  if (!isPreview) {
    await deployProduction(env, homeValues(workerConfig.env), placed, worker);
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
