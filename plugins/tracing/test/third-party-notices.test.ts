import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const bundle = readFileSync(join(pluginRoot, "dist/index.mjs"), "utf8");
const notices = readFileSync(join(pluginRoot, "../../THIRD-PARTY-NOTICES.txt"), "utf8");

function findLicense(sourceFile: string): string {
  for (let folder = dirname(sourceFile); folder !== dirname(folder); folder = dirname(folder)) {
    const license = readdirSync(folder).find((file) => /^licen[cs]e/i.test(file));
    if (license) return join(folder, license);
  }
  throw new Error(`No license file found above ${sourceFile}`);
}

function libraryName(licenseFile: string): string {
  const [scope, name] = dirname(licenseFile).split(sep).slice(-2);
  return scope.startsWith("@") ? `${scope}/${name}` : name;
}

it("includes the license of every library bundled into the plugin and nothing else", () => {
  const licenses = new Set(
    Array.from(bundle.matchAll(/^\/\/#region (.*\/node_modules\/.*)$/gm), (match) =>
      findLicense(join(pluginRoot, match[1])),
    ),
  );
  const listed = notices
    .split(/^-{72}$/m)
    .slice(1)
    .map((section) => section.trim().split("\n")[0]);

  expect(listed.sort()).toEqual([...new Set(Array.from(licenses, libraryName))].sort());
  for (const license of licenses) {
    expect(notices).toContain(readFileSync(license, "utf8").trim());
  }
});
