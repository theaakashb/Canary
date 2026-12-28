import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

test("only the newest vX.Y.Z tag on main that matches package.json is released", () => {
  const repo = mkdtempSync(join(tmpdir(), "canary-release-"));
  const remote = mkdtempSync(join(tmpdir(), "canary-release-remote-"));
  const run = (command: string, ...args: string[]) => spawnSync(command, args, { cwd: repo, encoding: "utf8" });
  const git = (...args: string[]) => {
    const result = run("git", "-c", "user.name=Example", "-c", "user.email=example@example.com", ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const commit = (packageVersion: string) => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ version: packageVersion }));
    git("add", ".");
    git("commit", "-q", "-m", packageVersion);
  };
  const check = (tag: string) => run("bash", join(ROOT, "scripts/check-release-tag.sh"), tag);
  const refused = (tag: string, reason: RegExp) => {
    const result = check(tag);
    assert.equal(result.status, 1, `${tag} was accepted`);
    assert.match(result.stderr, reason);
  };
  try {
    git("init", "-q", "--bare", remote);
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", remote);
    commit("0.9.0");
    git("tag", "v0.9.0");
    git("push", "-q", "origin", "main", "v0.9.0");
    assert.equal(check("v0.9.0").status, 0);
    refused("v0.9.1", /package\.json says 0\.9\.0/);
    for (const tag of ["0.9.0", "v0.9", "v0.9.0-rc.1", "v0.9.0;id", "v00.9.0"]) refused(tag, /not of the form/);

    commit("0.10.0");
    git("tag", "-a", "-m", "annotated", "v0.10.0");
    git("push", "-q", "origin", "v0.10.0");
    refused("v0.10.0", /not on main/);
    git("push", "-q", "origin", "main");
    assert.equal(check("v0.10.0").status, 0);

    // Tags that could never be released do not count as newer.
    for (const tag of ["v0.10.0-rc.1", "v2", "v1.0.0.0"]) git("tag", tag);
    assert.equal(check("v0.10.0").status, 0);

    // The local tag stays, as in a workflow that runs again.
    git("push", "-q", "origin", ":v0.10.0");
    refused("v0.10.0", /deleted or moved/);
    git("push", "-q", "origin", "v0.9.0^{commit}:refs/tags/v0.10.0");
    refused("v0.10.0", /deleted or moved/);

    // An older version tagged or run again later would move `latest` back.
    git("checkout", "-q", "v0.9.0");
    refused("v0.9.0", /v0\.10\.0 is newer/);
  } finally {
    for (const path of [repo, remote]) rmSync(path, { recursive: true, force: true });
  }
});

test("the guides and the Compose example name the version in package.json", () => {
  const docs = readdirSync(join(ROOT, "docs")).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`);
  for (const file of ["README.md", "compose.example.yml", ...docs]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const [match, found] of text.matchAll(/(?:ghcr\.io\/theaakashb\/canary:|\/Canary\/v)(\d+\.\d+\.\d+)/g)) {
      assert.equal(found, version, `${file} has ${match}`);
    }
  }
  assert.match(readFileSync(join(ROOT, "compose.example.yml"), "utf8"), /^ {4}image: ghcr\.io\/theaakashb\/canary:\d/m);
});
