// eslint-disable-next-line no-restricted-imports -- CI script, not part of the Octo process
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Publishes every package staged in the selected workspace's dist/npm. Other
// packages are published before the main package so Octofriend's shim never
// points at a platform package that isn't on the registry yet.
//
// Versions npm already has are skipped rather than treated as an error, so
// re-running a failed release from the GitHub UI picks up where it stopped.
//
// CI-only: runs from .github/workflows/release*.yml.

const workspace = process.argv[2];
if (workspace == null) {
  throw new Error("usage: bun scripts/ci/publish.ts <workspace>");
}

const root = path.join(import.meta.dir, "../..");
const packageDir = path.join(root, workspace);
if (!fs.existsSync(packageDir) || !fs.statSync(packageDir).isDirectory()) {
  throw new Error(`workspace directory does not exist: ${workspace}`);
}

const outDir = path.join(packageDir, "dist/npm");
const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));

// package.ts clears dist/npm before staging, so every directory here belongs
// to this release.
const directories = fs
  .readdirSync(outDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name);
if (!directories.includes(packageJson.name)) {
  throw new Error(`missing staged ${packageJson.name} package in ${outDir}`);
}
const order = [...directories.filter(name => name !== packageJson.name).sort(), packageJson.name];

type Staged = { dir: string; name: string; version: string };

// Reading every manifest up front fails before publishing anything if staging
// was skipped or incomplete, rather than partway through the release.
const staged: Staged[] = order.map(dirName => {
  const dir = path.join(outDir, dirName);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  return { dir, name: manifest.name, version: manifest.version };
});

for (const pkg of staged) {
  if (await isPublished(pkg)) {
    console.log(`${pkg.name}@${pkg.version} is already published; skipping`);
    continue;
  }

  console.log(`Publishing ${pkg.name}@${pkg.version}`);
  run("npm", [
    "publish",
    pkg.dir,
    "--access",
    "public",
    "--ignore-scripts",
    // Keep prereleases off `latest` so installation still resolves to the
    // last stable release.
    "--tag",
    pkg.version.includes("-") ? "next" : "latest",
  ]);
}

async function isPublished(pkg: Staged): Promise<boolean> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/${pkg.version}`;
  const response = await fetch(url);
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(`Unexpected npm registry response for ${url}: HTTP ${response.status}`);
  }
  return true;
}

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}
