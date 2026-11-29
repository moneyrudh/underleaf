#!/usr/bin/env bun
/**
 * Build the desktop app (macOS, Apple silicon for now).
 *   bun run app          a release build: desktop/artifacts/ gets the .dmg (unsigned)
 *   bun run app --dev    a quick build with the console attached, then opens it
 *
 * Gathers desktop/resources/ (git-ignored) first:
 *   bin/underleaf-server   this repo's server as one executable (bun build --compile; the page and pdf.js are inside)
 *   bin/tectonic           the LaTeX engine for people without TeX installed (downloaded once, checked by hash)
 *   templates/             the starting points and Claude's instructions
 * then has Electrobun wrap desktop/src/main.ts, which starts that server and shows it in a window.
 */
import path from "node:path";
import { chmod, cp, mkdir, rm } from "node:fs/promises";
import { REPO } from "../src/repo";

const dev = process.argv.includes("--dev");
const DESKTOP = path.join(REPO, "desktop");
const RES = path.join(DESKTOP, "resources");
const BIN = path.join(RES, "bin");
const CACHE = path.join(REPO, "build", "app-cache"); // downloads kept between builds (build/ is git-ignored)

const ELECTROBUN = "electrobun@2.0.7";
const TECTONIC = {
  version: "0.17.0",
  file: "tectonic-0.17.0-aarch64-apple-darwin.tar.gz",
  sha256: "a3f1cac7c5678f01661a92212f58480ae3b0634115d880dbc59e2953ded45667",
};

if (process.platform !== "darwin" || process.arch !== "arm64") {
  console.error("The app builds on macOS with Apple silicon for now.");
  process.exit(1);
}

async function run(cmd: string[], cwd = REPO) {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(" ")} failed`);
}

const step = (text: string) => console.log(`\n▸ ${text}`);

await mkdir(BIN, { recursive: true });
await mkdir(CACHE, { recursive: true });

step("server → one executable");
await run(["bun", "build", "--compile", "--minify", "--target=bun-darwin-arm64", "src/server.ts", "--outfile", path.join(BIN, "underleaf-server")]);

step(`Tectonic ${TECTONIC.version}`);
const archive = path.join(CACHE, TECTONIC.file);
if (!(await Bun.file(archive).exists())) {
  const url = `https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%40${TECTONIC.version}/${TECTONIC.file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`downloading ${url}: ${res.status}`);
  await Bun.write(archive, res);
}
const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(archive).arrayBuffer()).digest("hex");
if (hash !== TECTONIC.sha256) {
  await rm(archive);
  throw new Error(`${TECTONIC.file} isn't the file we expect (sha256 ${hash}); deleted it, run again to download it afresh`);
}
await run(["tar", "-xzf", archive, "-C", BIN, "tectonic"]);
await chmod(path.join(BIN, "tectonic"), 0o755);

step("templates");
await rm(path.join(RES, "templates"), { recursive: true, force: true });
await cp(path.join(REPO, "templates"), path.join(RES, "templates"), { recursive: true });

step(`app (${dev ? "dev" : "release"} build)`);
const electrobun = ["bunx", ELECTROBUN];
if (!(await Bun.file(path.join(DESKTOP, ".hutch", "devkit", "tsconfig.json")).exists())) await run([...electrobun, "prepare"], DESKTOP);
await run([...electrobun, "build", `--env=${dev ? "dev" : "stable"}`], DESKTOP);

if (dev) {
  step("opening it (its console is this terminal; Ctrl+C quits)");
  await run([...electrobun, "run", "--env=dev"], DESKTOP);
} else {
  const out = path.join(DESKTOP, "artifacts");
  const dmg = [...new Bun.Glob("*.dmg").scanSync(out)];
  console.log(`\n✓ ${dmg.map((f) => path.join(out, f)).join("\n  ") || out}`);
}
