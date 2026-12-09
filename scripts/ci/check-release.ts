// eslint-disable-next-line no-restricted-imports -- CI script, not part of the Octo process
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Decides whether a push to main has something to release, by asking whether
// the push changed the selected workspace's package.json version.
//
// Deliberately nothing but git history: a release has to be visible in the PR
// a reviewer approved. Checking the npm registry instead would mean that
// clicking merge could ship a release even though the diff never touched the
// version, because some earlier release failed partway through. Retrying a
// failed release is what re-running the job is for.
//
// CI-only: runs from .github/workflows/release*.yml.

const workspace = process.argv[2];
const before = process.env["BEFORE"];
const after = process.env["AFTER"];
if (workspace == null || before == null || after == null) {
  throw new Error("usage: BEFORE=<sha> AFTER=<sha> bun scripts/ci/check-release.ts <workspace>");
}

const root = path.join(import.meta.dir, "../..");
const workspaceDir = path.join(root, workspace);
if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
  throw new Error(`workspace directory does not exist: ${workspace}`);
}

const manifestPath = path.join(workspace, "package.json");
const packageJson = JSON.parse(fs.readFileSync(path.join(root, manifestPath), "utf8"));
const release = versionChanged(before, after);

if (release) {
  console.log(`Releasing ${packageJson.name}@${packageJson.version}`);
} else {
  console.log(`version unchanged; ${packageJson.name}@${packageJson.version} already released`);
}

const outputs: Record<string, string> = {
  release: String(release),
  version: packageJson.version,
};

const outputFile = process.env["GITHUB_OUTPUT"];
if (outputFile == null) {
  for (const [key, value] of Object.entries(outputs)) {
    console.log(`${key}=${value}`);
  }
} else {
  fs.appendFileSync(
    outputFile,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}

function versionChanged(before: string, after: string): boolean {
  return versionAt(before) !== versionAt(after);
}

function versionAt(sha: string): string {
  // Octofriend's pre-workspace releases kept their manifest at the repository
  // root. Trying both locations is harmless for other workspace names because
  // the package name must match as well.
  for (const candidate of [manifestPath, "package.json"]) {
    const result = spawnSync("git", ["show", `${sha}:${candidate}`], {
      cwd: root,
      encoding: "utf8",
    });
    if (result.status !== 0) continue;
    const { name, version } = JSON.parse(result.stdout);
    if (name === packageJson.name && typeof version === "string") return version;
  }
  throw new Error(`No ${packageJson.name} manifest with a version at ${sha}`);
}
