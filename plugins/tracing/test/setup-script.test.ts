import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const script = path.join(repoRoot, "scripts", "setup.sh");
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf-8"));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-setup-script-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (fakeCodex?: string, fakeUname?: string) => {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  if (fakeCodex) fs.writeFileSync(path.join(bin, "codex"), fakeCodex, { mode: 0o755 });
  if (fakeUname) fs.writeFileSync(path.join(bin, "uname"), fakeUname, { mode: 0o755 });
  return spawnSync("sh", [script], {
    encoding: "utf-8",
    env: { HOME: dir, PATH: `${bin}:/usr/bin:/bin`, CALLS: path.join(dir, "calls") },
  });
};

it("installs the plugin and marketplace the repo actually publishes", () => {
  const result = run(`#!/bin/sh\necho "$*" >> "$CALLS"\n`);
  const marketplace = readJson(".agents/plugins/marketplace.json");
  const plugin = readJson("plugins/tracing/.codex-plugin/plugin.json");

  expect(result.status).toBe(0);
  expect(fs.readFileSync(path.join(dir, "calls"), "utf-8").trim().split("\n")).toEqual([
    `plugin marketplace add ${plugin.repository.replace("https://github.com/", "")}`,
    `plugin marketplace upgrade ${marketplace.name}`,
    `plugin add ${plugin.name}@${marketplace.name}`,
  ]);
});

it("stops without claiming success when a codex step fails", () => {
  const result = run(`#!/bin/sh\n[ "$1 $2" = "plugin add" ] && exit 1\nexit 0\n`);

  expect(result.status).not.toBe(0);
  expect(result.stdout).not.toContain("is installed");
});

it("warns that Linux needs Node when it's missing", () => {
  const result = run(`#!/bin/sh\nexit 0\n`, `#!/bin/sh\necho Linux\n`);

  expect(result.status).toBe(0);
  expect(result.stderr).toContain("Install Node.js 22 or newer");
});

it("explains how to fix a missing codex command", () => {
  const result = run();

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Codex isn't installed");
});
