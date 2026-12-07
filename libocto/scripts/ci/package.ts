/// <reference types="bun-types" />

import fs from "node:fs";
import path from "node:path";
import packageJson from "../../package.json" with { type: "json" };

// Assembles the publishable npm package under dist/npm/, ready for
// `npm publish <dir>`. Releases publish this directory, not the workspace
// manifest: Octofriend always imports and bundles libocto's TypeScript source.

const sdk = path.join(import.meta.dir, "../..");
const root = path.dirname(sdk);
const outDir = path.join(sdk, "dist/npm");
const dir = path.join(outDir, packageJson.name);
const built = path.join(sdk, "dist");
const builtSource = path.join(built, "source");
const builtTesting = path.join(built, "testing");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

function writeFile(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function writePackageJson(dir: string, contents: Record<string, unknown>): void {
  writeFile(path.join(dir, "package.json"), JSON.stringify(contents, null, 2) + "\n");
}

function copyFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// dist/ is gitignored, so a fresh checkout reaching this point means the build
// step was skipped rather than that something is subtly wrong.
if (!fs.existsSync(builtSource) || !fs.existsSync(builtTesting)) {
  throw new Error(`missing compiled SDK in ${path.relative(root, built)}; run the build first`);
}

fs.cpSync(builtSource, path.join(dir, "source"), { recursive: true });
fs.cpSync(builtTesting, path.join(dir, "testing"), { recursive: true });
copyFile(path.join(root, "LICENSE"), path.join(dir, "LICENSE"));

writePackageJson(dir, {
  name: packageJson.name,
  version: packageJson.version,
  description: packageJson.description,
  license: packageJson.license,
  type: packageJson.type,
  repository: packageJson.repository,
  types: "./source/index.d.ts",
  exports: {
    ".": {
      types: "./source/index.d.ts",
      import: "./source/index.js",
    },
    "./testing": {
      types: "./testing/mock-transport.d.ts",
      import: "./testing/mock-transport.js",
    },
  },
  dependencies: packageJson.dependencies,
  publishConfig: { access: "public" },
});

console.log(`Staged ${packageJson.name}@${packageJson.version} in ${path.relative(root, dir)}/`);
