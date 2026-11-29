import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import type { LatexStatus } from "../../shared/types";
import { HOME } from "../home";
import { RESOURCES } from "../repo";

/**
 * Tectonic: a self-contained LaTeX engine (XeTeX-based) that downloads the files a document uses the
 * first time it needs them, so underleaf works with no TeX installed. The app ships it in its resources;
 * on a development machine it can come from the PATH. A TeX installation, when present, is preferred:
 * documents written for pdfLaTeX (most resumes) build exactly as they always have.
 *
 * Without TeX, a fresh install has none of those files yet, so the first build would sit at "Building"
 * for a minute or two. Instead, every start checks whether Tectonic has been set up (its cache in
 * underleaf's data folder, marked once a setup finished) and, if not, sets it up right away by building
 * each template once, with a bar on the page counting the files. Builds wait for it.
 */

export const TECTONIC = Bun.which("tectonic") ?? (existsSync(path.join(RESOURCES, "bin", "tectonic")) ? path.join(RESOURCES, "bin", "tectonic") : null);

/** Tectonic's downloads live with underleaf's other data (so they're found, and go when it does). */
const CACHE = path.join(HOME, "tectonic");
const READY = path.join(CACHE, ".underleaf-ready");

/** Most documents build with pdfLaTeX; without it, Tectonic builds them and has to be set up. */
const needsTectonic = () => TECTONIC !== null && !Bun.which("pdflatex");

let status: LatexStatus = { state: "ready" };
const listeners = new Set<(s: LatexStatus) => void>();
let lastEmit = 0;

export const latexStatus = () => status;
export function onLatexStatus(fn: (s: LatexStatus) => void) {
  listeners.add(fn);
}

/** A new status; file counts are sent at most every 200 ms, anything else at once. */
function set(next: LatexStatus) {
  const counting = next.state === status.state && "files" in next;
  status = next;
  if (counting && performance.now() - lastEmit < 200) return;
  lastEmit = performance.now();
  for (const fn of listeners) fn(next);
}

let setup: Promise<boolean> | null = null;

/** Resolves once builds can run: true when Tectonic is ready (or isn't needed), false if setting it up failed. */
export const latexReady = (): Promise<boolean> => setup ?? Promise.resolve(true);

/** Set Tectonic up if it's needed and hasn't been (checked on every start, so a deleted cache is noticed). */
export function checkLatex() {
  if (needsTectonic() && !existsSync(READY)) setup = warmUp();
}

/** Try again after a failed setup. Resolves true when it worked (then everything should be rebuilt). */
export function retryLatexSetup(): Promise<boolean> {
  if (status.state !== "failed") return latexReady();
  setup = warmUp();
  return setup;
}

async function warmUp(): Promise<boolean> {
  let files = 0;
  set({ state: "setting-up", files });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "underleaf-latex-"));
  try {
    await mkdir(CACHE, { recursive: true });
    for (const { name, open } of await templateDocs()) {
      const dir = path.join(scratch, name);
      await cp(path.join(RESOURCES, "templates", name, "files"), dir, { recursive: true });
      const out = path.join(dir, ".out");
      await mkdir(out, { recursive: true });
      const result = await runTectonic(compileArgs(open, out), dir, (file) => set({ state: "setting-up", files: ++files, latest: file }));
      if (!result.ok) {
        console.error(`LaTeX setup: building the ${name} template failed: ${result.error}`);
        set({ state: "failed", message: "Couldn't download what LaTeX needs. Check your internet connection, then try again." });
        return false;
      }
    }
    await Bun.write(READY, new Date().toISOString() + "\n");
    console.log(`LaTeX set up (${files} files)`);
    set({ state: "ready" });
    return true;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Each template's main document, the resume first (the one most people start with). */
async function templateDocs(): Promise<{ name: string; open: string }[]> {
  const root = path.join(RESOURCES, "templates");
  const out: { name: string; open: string }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    const meta = (await Bun.file(path.join(root, entry.name, "template.json")).json().catch(() => null)) as { open?: string } | null;
    if (meta?.open?.endsWith(".tex")) out.push({ name: entry.name, open: meta.open });
  }
  return out.sort((a, b) => Number(b.name === "resume") - Number(a.name === "resume"));
}

/** One run does every pass, and BibTeX, itself. Keep the log for diagnostics and the page count. */
export const compileArgs = (file: string, outDir: string) => ["-X", "compile", file, "--outdir", outDir, "--keep-logs"];

/**
 * Run Tectonic, calling `onDownload` for each file it downloads ("note: downloading geometry.sty").
 * `error` is the first error it printed, for when its log has nothing (it couldn't download, say).
 */
export async function runTectonic(args: string[], cwd: string, onDownload?: (file: string) => void): Promise<{ ok: boolean; error: string }> {
  const proc = Bun.spawn([TECTONIC!, ...args], {
    cwd,
    env: { ...process.env, TECTONIC_CACHE_DIR: CACHE },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let error = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of stream) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const file = line.match(/^note: downloading (.+)$/)?.[1];
        if (file) onDownload?.(file.trim());
        else if (!error) {
          // "error: …", or offline, a panic: "called `Result::unwrap()` on an `Err` value: this bundle isn't cached…"
          const message = line.match(/^error: (.+)/)?.[1] ?? line.match(/on an `Err` value: (.+)/)?.[1];
          if (message) error = message.trim();
        }
      }
    }
  };
  await Promise.all([read(proc.stdout), read(proc.stderr)]);
  return { ok: (await proc.exited) === 0, error };
}

/**
 * A build that's downloading files it hasn't needed before (a package no template uses): shown like the
 * setup, without taking over a setup or a failure that's already showing.
 */
export function fetching(files: number, latest: string) {
  if (status.state === "ready" || status.state === "fetching") set({ state: "fetching", files, latest });
}
export function fetched() {
  if (status.state === "fetching") set({ state: "ready" });
}
