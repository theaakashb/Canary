import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import * as ts from "typescript";

const require = createRequire(import.meta.url);

/**
 * A Worker in plain workerd, whose requests go straight to the network.
 * Miniflare unpacks compressed answers on the way, so what the runtime does
 * with them does not show there. `script` is the entry module; `sources` are
 * files of `src` it can import, such as `./scheduler/keyword.ts`. `trusted` is
 * the certificate its connections accept, besides none.
 */
export async function startWorkerd(script: string, sources: string[], trusted?: string): Promise<{ pid: number; post: (body: unknown) => Promise<unknown>; stop: () => Promise<void> }> {
  const { default: binary } = createRequire(require.resolve("miniflare"))("workerd") as { default: string };
  const directory = await mkdtemp(join(tmpdir(), "canary-workerd-"));
  await writeFile(join(directory, "main.js"), script);
  if (trusted !== undefined) await writeFile(join(directory, "trusted.pem"), trusted);
  for (const name of sources) {
    const source = await readFile(join(import.meta.dirname, "..", "..", "src", name), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), outputText);
  }
  const modules = ["main.js", ...sources].map((name) => `(name = "${name}", esModule = embed "${name}")`);
  await writeFile(
    join(directory, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (modules = [${modules.join(", ")}], compatibilityDate = "2026-12-17")),
    (name = "internet", network = (allow = ["public", "private"]${trusted === undefined ? "" : ', tlsOptions = (trustedCertificates = [embed "trusted.pem"])'})),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);`,
  );
  const child = spawn(binary, ["serve", join(directory, "config.capnp"), "--control-fd=3"], { stdio: ["ignore", "inherit", "inherit", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const port = await new Promise<number>((resolve, reject) => {
    let text = "";
    (child.stdio[3] as Readable).on("data", (data: Buffer) => {
      text += data.toString();
      const listening = /"port":\s*(\d+)/.exec(text);
      if (listening) resolve(Number(listening[1]));
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("workerd stopped before it listened")));
  });
  return {
    pid: child.pid!,
    post: async (body) => (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(body) })).json(),
    async stop() {
      child.kill();
      await exited;
      await rm(directory, { recursive: true });
    },
  };
}
