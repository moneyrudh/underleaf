/**
 * End-to-end smoke test: a scratch workspace with history, the real server, and headless
 * Chrome driven over the DevTools protocol. Run before and after refactors.
 *
 *   bun run smoke            # needs Google Chrome (or set CHROME=/path/to/chrome)
 *   bun run smoke --keep     # leave the scratch folder for a look afterwards
 *
 * Claude is replaced by a stand-in script, so this never starts your real `claude`.
 */
import os from "node:os";
import path from "node:path";
import { chmod, cp, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { REPO } from "../src/repo";
import { API, url } from "../shared/protocol";

const KEEP = process.argv.includes("--keep");
const MOD = process.platform === "darwin" ? "Meta" : "Control";

// ---------- setup ----------

const chrome =
  process.env.CHROME ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"].find((p) => Bun.file(p).size > 0) ??
  Bun.which("google-chrome") ??
  Bun.which("chromium") ??
  Bun.which("chromium-browser");
if (!chrome) {
  console.error("smoke: Chrome not found. Install Google Chrome or set CHROME=/path/to/chrome.");
  process.exit(1);
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "underleaf-smoke-"));
const latex = path.join(tmp, "latex");
const other = path.join(tmp, "other"); // a second workspace to switch to
const userHome = path.join(tmp, "user"); // its Desktop / Downloads / Documents, for saving PDFs
const home = path.join(tmp, "home");
await mkdir(latex, { recursive: true });
await mkdir(path.join(latex, "memory"), { recursive: true });
await mkdir(other, { recursive: true });
// Agent files, as a resume workspace has them (folders you open don't get them added).
await Bun.write(path.join(latex, "CLAUDE.md"), "# Claude\n");
await Bun.write(path.join(latex, "memory", "profile.md"), "# Profile\n");
await Bun.write(path.join(other, "other.tex"), "\\documentclass{article}\n\\begin{document}\nThe other workspace.\n\\end{document}\n");
const main = path.join(latex, "main.tex");
await cp(path.join(REPO, "templates", "resume", "files", "resume.tex"), main);
await Bun.write(path.join(latex, "notes.md"), "# notes\n\n- first\n");

// A stand-in for the Claude Code CLI: notes the hook token it was given, prints a line, then echoes input.
const fakeClaude = path.join(tmp, "fake-claude");
const tokenFile = path.join(tmp, "hook-token");
const argsFile = path.join(tmp, "claude-args"); // the arguments of the latest start
await Bun.write(fakeClaude, `#!/bin/sh\nprintf '%s' "$UNDERLEAF_HOOK_TOKEN" > '${tokenFile}'\nprintf '%s\\n' "$@" > '${argsFile}'\necho "fake claude ready in $(basename "$PWD")"\nexec cat\n`);
await chmod(fakeClaude, 0o755);

// A stand-in for the system save dialog: notes each time it's shown, and "chooses" draft.pdf in the folder it starts in.
const fakeSaveDialog = path.join(tmp, "fake-save-dialog");
const dialogsFile = path.join(tmp, "save-dialogs");
await Bun.write(fakeSaveDialog, `#!/bin/sh\necho shown >> '${dialogsFile}'\nprintf '%s/draft.pdf' "$2"\n`);
await chmod(fakeSaveDialog, 0o755);
const dialogsShown = async () => (await Bun.file(dialogsFile).text().catch(() => "")).split("\n").filter(Boolean).length;
const downloads = path.join(userHome, "Downloads");
const desktop = path.join(userHome, "Desktop");
await mkdir(downloads, { recursive: true });

// History with a few versions: init → two edits. history.ts reads UNDERLEAF_HOME when it's
// loaded, so set it first and import afterwards (never touch the real ~/.underleaf).
process.env.UNDERLEAF_HOME = home;
const { HistoryStore, editLabel } = await import("../src/history/store");
const store = (await HistoryStore.open(latex))!;
const replace = async (from: string, to: string) => {
  const text = await Bun.file(main).text();
  if (!text.includes(from)) throw new Error(`smoke setup: "${from}" not in the template`);
  await Bun.write(main, text.replace(from, to));
};
await replace("Owned the order-status service", "Led the order-status service");
await store.snapshot({ kind: "edit", author: "You", label: (c) => editLabel(c) });
await replace("Reduced p99 latency", "Cut p99 latency");
await store.snapshot({ kind: "claude", author: "Claude", label: "Claude: Tighten the bullets" });

const port = freePort();
const debugPort = freePort();
const server = Bun.spawn(["bun", path.join(REPO, "src/server.ts"), latex, "--port", String(port), "--no-open"], {
  env: { ...process.env, UNDERLEAF_HOME: home, UNDERLEAF_CLAUDE_BIN: fakeClaude, UNDERLEAF_USER_HOME: userHome, UNDERLEAF_SAVE_DIALOG: fakeSaveDialog },
  stdout: "pipe",
  stderr: "pipe",
});
const serverLog: string[] = [];
collect(server.stdout, serverLog);
collect(server.stderr, serverLog);

const browser = Bun.spawn(
  [chrome, "--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
  { stdout: "ignore", stderr: "ignore" },
);

let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  server.kill();
  browser.kill();
  await Promise.all([server.exited, browser.exited]);
  if (KEEP) console.log(`\nscratch kept at ${tmp}`);
  else await rm(tmp, { recursive: true, force: true });
}

// Leave nothing running if the test itself breaks.
process.on("uncaughtException", async (e) => {
  console.error(`\nsmoke: ${e.message}\n${serverLog.slice(-15).join("\n")}`);
  await cleanup();
  process.exit(1);
});
process.on("unhandledRejection", (e) => process.emit("uncaughtException", e as Error));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => cleanup().then(() => process.exit(130)));

// ---------- DevTools client ----------

await until(() => serverLog.some((l) => l.includes("underleaf →")), 20_000, "server start");
const cdp = await connect(debugPort);
await cdp.send("Runtime.enable");
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 2, mobile: false });
const pageErrors: string[] = [];
cdp.on("Runtime.exceptionThrown", (p) => pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));

const js = async <T = unknown>(expression: string): Promise<T> => {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`in page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value as T;
};
const waitFor = (expression: string, what: string, ms = 10_000) => until(async () => !!(await js(expression)), ms, what);
const click = (selector: string) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
const status = () => js<string>("document.getElementById('status').textContent");

async function press(key: string, modifiers: string[] = []) {
  const bits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as Record<string, number>;
  let mods = modifiers.reduce((m, k) => m | bits[k]!, 0);
  if (/^[A-Z]$/.test(key)) mods |= 8;
  const code =
    { Escape: "Escape", Enter: "Enter", ",": "Comma", ".": "Period", "]": "BracketRight", "[": "BracketLeft", "+": "Equal", "=": "Equal" }[key] ??
    (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key);
  const vk = { Escape: 27, Enter: 13, ",": 188, ".": 190, "]": 221, "[": 219 }[key] ?? key.toUpperCase().charCodeAt(0);
  const printable = key.length === 1 && !(mods & 6);
  await cdp.send("Input.dispatchKeyEvent", { type: printable ? "keyDown" : "rawKeyDown", key, code, modifiers: mods, text: printable ? key : undefined, windowsVirtualKeyCode: vk });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers: mods, windowsVirtualKeyCode: vk });
  await Bun.sleep(40);
}
const focusPreview = () => js("document.getElementById('preview-pane').focus()");

// ---------- checks ----------

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  const t0 = performance.now();
  try {
    await fn();
    console.log(`  ✓ ${name}  \x1b[2m${Math.round(performance.now() - t0)}ms\x1b[0m`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${(e as Error).message}`);
  }
}
function expect(ok: unknown, message: string) {
  if (!ok) throw new Error(message);
}

console.log(`underleaf smoke test  (${tmp})\n`);

await check("every element id the code looks up exists in index.html", async () => {
  const html = await Bun.file(path.join(REPO, "public", "index.html")).text();
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!));
  const missing: string[] = [];
  for await (const file of new Bun.Glob("public/**/*.ts").scan({ cwd: REPO })) {
    const code = await Bun.file(path.join(REPO, file)).text();
    for (const m of code.matchAll(/\$(?:<[^>]+>)?\("([\w-]+)"\)|getElementById\("([\w-]+)"\)/g)) {
      const id = (m[1] ?? m[2])!;
      if (!ids.has(id)) missing.push(`${id} (${file})`);
    }
  }
  expect(missing.length === 0, `not in index.html: ${missing.join(", ")}`);
});

await cdp.send("Page.navigate", { url: `http://localhost:${port}/#latex/main.tex` });

await check("opens and compiles the document", async () => {
  await waitFor("document.querySelectorAll('#viewer canvas.page').length > 0", "first PDF page", 20_000);
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "the Built status", 20_000); // a background build may still be finishing
  const files = await js<string>("[...document.querySelectorAll('#tree .row .name')].map(n => n.textContent).join(',')");
  expect(files.includes("main.tex") && files.includes("notes.md"), `tree: ${files}`);
});

await check("with TeX installed, LaTeX needs no setup: the setup bar stays hidden", async () => {
  // The bar is for Tectonic's first run (no TeX installed); this machine builds with its own TeX.
  expect(await js<boolean>("document.getElementById('latex-bar').hidden"), "the LaTeX setup bar is showing");
});

await check("zoom menu: a preset changes the zoom and its label", async () => {
  await click("#zoom-menu-btn");
  await waitFor("!document.getElementById('zoom-menu').hidden", "zoom menu");
  await click("[data-zoom='1.5']");
  await waitFor("document.getElementById('zoom-label').textContent === '150%' && document.getElementById('zoom-menu').hidden", "150% and menu closed");
  await click("#zoom-menu-btn");
  await click("#zoom-fit");
  await waitFor("document.getElementById('zoom-label').textContent === 'Fit'", "back to Fit");
});

await check("a shortcut closes an open menu, and keys work right after", async () => {
  await click("#zoom-menu-btn");
  await waitFor("!document.getElementById('zoom-menu').hidden", "zoom menu");
  await press("p", [MOD]);
  await waitFor("document.getElementById('zoom-menu').hidden && !document.getElementById('palette').hidden", "menu closed, palette open");
  await press("Escape");
  await waitFor("document.getElementById('palette').hidden", "palette closed");
  await focusPreview();
  await press("+");
  await waitFor("document.getElementById('zoom-label').textContent !== 'Fit'", "+ zoomed in");
  await press("=");
  await waitFor("document.getElementById('zoom-label').textContent === 'Fit'", "= back to Fit");
});

await check("the workspace's Claude settings carry underleaf's guardrails and hooks", async () => {
  const { GUARDRAILS } = await import("../src/workspace/guardrails");
  const settings = await Bun.file(path.join(latex, ".claude", "settings.json")).json();
  for (const kind of ["deny", "ask"] as const) {
    const missing = GUARDRAILS[kind].filter((r) => !settings.permissions?.[kind]?.includes(r));
    expect(missing.length === 0, `${kind} rules missing: ${missing.join(", ")}`);
  }
  expect(settings.permissions?.blockWritesOutsideWorkingDirectories === true, "writes outside the workspace aren't blocked");
  expect(JSON.stringify(settings.hooks ?? {}).includes("event=stop"), "Stop hook missing");
});

await check("guardrails merge: the user's own rules stay, rules underleaf dropped go, repeat runs change nothing", async () => {
  const { ensureClaudeSettings } = await import("../src/workspace/claude-settings");
  const { GUARDRAILS } = await import("../src/workspace/guardrails");
  const dir = path.join(tmp, "settings-merge");
  await Bun.write(path.join(dir, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(npm publish *)", "Bash(old-rule *)"], allow: ["Read"] }, model: "opus" }));
  await Bun.write(path.join(dir, ".underleaf", "managed-settings.json"), JSON.stringify({ deny: ["Bash(old-rule *)"], ask: [] }));
  await ensureClaudeSettings(dir, null);
  const first = await Bun.file(path.join(dir, ".claude", "settings.json")).text();
  const s = JSON.parse(first);
  expect(s.permissions.deny.includes("Bash(npm publish *)") && s.permissions.allow.includes("Read") && s.model === "opus", "the user's own settings were changed");
  expect(!s.permissions.deny.includes("Bash(old-rule *)"), "a rule underleaf no longer ships was kept");
  expect(GUARDRAILS.deny.every((r) => s.permissions.deny.filter((x: string) => x === r).length === 1), "guardrails missing or duplicated");
  expect(!s.hooks, "hooks written without history");
  await ensureClaudeSettings(dir, null);
  expect((await Bun.file(path.join(dir, ".claude", "settings.json")).text()) === first, "a second run changed the file");
});

await check("agent files: hidden by default, one click shows them", async () => {
  await waitFor("/\\d+ of Claude's files hidden/.test(document.getElementById('tree-foot').textContent)", "the hidden-files line");
  await click("#agent-toggle");
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'CLAUDE.md')", "CLAUDE.md listed");
  await click("#agent-toggle");
  await waitFor("![...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'CLAUDE.md')", "hidden again");
});

await check("Claude pane runs the CLI in a terminal", async () => {
  await waitFor("document.querySelector('#terminal .xterm-rows')?.textContent.includes('fake claude ready')", "terminal output");
});

await check("version bar lists the history", async () => {
  await waitFor("document.querySelectorAll('#version-track .vdot').length >= 4", "version dots"); // 3 snapshots + Now
});

await check("views an earlier version, Esc goes back", async () => {
  await click("#version-track .vdot");
  await waitFor("!document.getElementById('snapshot-banner').hidden", "banner");
  await waitFor("document.getElementById('status').className.includes('info')", "compiled old version", 20_000);
  await focusPreview();
  await press("Escape");
  await waitFor("document.getElementById('snapshot-banner').hidden", "banner closed");
});

await check("⋯ menu: lists what applies, and runs it (compare)", async () => {
  await click("#more-btn");
  await waitFor("!document.getElementById('more-menu').hidden", "more menu");
  const items = await js<string>("[...document.querySelectorAll('#more-menu [role=menuitem]')].filter(i => !i.hidden).map(i => i.textContent.trim()).join(' | ')");
  expect(items.includes("Compare with previous version") && items.includes("Hide version bar"), `items: ${items}`);
  await click("#more-menu [data-command='compare-previous']");
  await waitFor("!document.getElementById('compare-bar').hidden && /change/i.test(document.getElementById('compare-status').textContent)", "comparison from the menu", 20_000);
  await press("Escape");
  await waitFor("document.getElementById('compare-bar').hidden", "comparison closed");
});

await check("compares with the previous version (C)", async () => {
  await focusPreview();
  await press("C");
  await waitFor("!document.getElementById('compare-bar').hidden && /change/.test(document.getElementById('status').textContent)", "comparison", 20_000);
  const marks = await js<number>("document.querySelectorAll('#diff .hl.add, #diff .hl.del').length");
  expect(marks > 0, "no highlights");
});

await check("picker menu opens, filters, Esc closes only the menu", async () => {
  await click("#compare-a");
  await waitFor("document.querySelectorAll('.menu li').length >= 4", "menu items");
  await press("Escape");
  await waitFor("!document.querySelector('.menu')", "menu closed");
  expect(!(await js<boolean>("document.getElementById('compare-bar').hidden")), "comparison closed too");
});

await check("source view (S), then Esc closes the comparison", async () => {
  await focusPreview();
  await press("S");
  await waitFor("document.querySelectorAll('#diff .src-row.add').length > 0", "source rows");
  await press("Escape");
  await waitFor("document.getElementById('compare-bar').hidden && !document.getElementById('viewer').hidden", "comparison closed");
});

await check("live edit recompiles and shows in a comparison", async () => {
  const builds = () => serverLog.filter((l) => l.startsWith("✓ main.tex")).length;
  const before = builds();
  await replace("Built an internal load-testing tool", "Built a distributed load-testing tool");
  await until(() => builds() > before, 20_000, "a rebuild after the edit");
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "built status");
  await focusPreview();
  await press("C");
  await waitFor("/change/.test(document.getElementById('status').textContent) && !document.getElementById('compare-bar').hidden", "comparison", 20_000);
  await press("Escape");
});

await check("restores an earlier version (two clicks), file changes on disk", async () => {
  await click("#version-track .vdot"); // the oldest
  await waitFor("!document.getElementById('snapshot-banner').hidden", "banner");
  await click("#snapshot-restore");
  await click("#snapshot-restore");
  await until(async () => (await Bun.file(main).text()).includes("Owned the order-status service"), 10_000, "restored text on disk");
});

await check("Save PDF (mod+S) asks where once, then saves over that file", async () => {
  // The restore above rebuilds main.tex: wait until that build has started and finished, since
  // Save PDF (rightly) refuses while one is running. "Built" can still be the previous build's.
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "built", 20_000);
  await Bun.sleep(600); // past the watcher's settle time, so a queued rebuild has begun
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "the rebuild finished", 20_000);
  const draft = path.join(downloads, "draft.pdf");
  await press("s", [MOD]);
  await until(async () => (await Bun.file(draft).slice(0, 4).text().catch(() => "")) === "%PDF", 10_000, "draft.pdf written, through the dialog");
  expect((await dialogsShown()) === 1, `dialogs shown: ${await dialogsShown()}`);
  await rm(draft);
  await press("s", [MOD]);
  await until(async () => await Bun.file(draft).exists(), 10_000, "saved over draft.pdf again");
  expect((await dialogsShown()) === 1, "asked where a second time");
  await click("#save-more");
  await waitFor("!document.getElementById('save-menu').hidden && document.getElementById('save-again-name').textContent === 'draft.pdf in Downloads'", "Save again names the file and folder");
  await press("Escape");
});

await check("Save to Desktop saves there with no dialog, and ⌘S follows it", async () => {
  await click("#save-more");
  await click("#save-menu [data-command='save-desktop']");
  await until(async () => await Bun.file(path.join(desktop, "main.pdf")).exists(), 10_000, "main.pdf on the Desktop");
  await waitFor("/Saved main.pdf to Desktop/.test(document.getElementById('toast').textContent)", "says where it went");
  expect((await dialogsShown()) === 1, "showed a dialog");
  // Someone else's file with the same name in Downloads is never replaced.
  await Bun.write(path.join(downloads, "main.pdf"), "not ours");
  await click("#save-more");
  await click("#save-menu [data-command='save-downloads']");
  await until(async () => await Bun.file(path.join(downloads, "main 2.pdf")).exists(), 10_000, "main 2.pdf beside the other file");
  expect((await Bun.file(path.join(downloads, "main.pdf")).text()) === "not ours", "replaced a file it didn't write");
  await rm(path.join(downloads, "main.pdf"));
  await click("#save-more");
  await click("#save-menu [data-command='save-desktop']");
  await waitFor("document.getElementById('save-again-name').textContent === 'main.pdf in Desktop'", "Desktop is where ⌘S saves now");
  await press("Escape");
});

await check("quick open (mod+P) lists files and opens one", async () => {
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "notes" });
  await press("Enter");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/notes.md'", "notes.md open");
});

await check("? opens the cheat sheet with every section", async () => {
  await focusPreview();
  await press("?");
  await waitFor("!document.getElementById('cheatsheet').hidden", "cheat sheet");
  const text = await js<string>("document.getElementById('cheatsheet-body').textContent");
  for (const want of ["Anywhere", "Files", "Preview", "Compare with previous version", "Go to file"]) expect(text.includes(want), `missing "${want}"`);
  await press("Escape");
  await waitFor("document.getElementById('cheatsheet').hidden", "cheat sheet closed");
});

await check("command palette (mod+shift+P) runs a command", async () => {
  await press("p", [MOD, "Shift"]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "toggle version bar" });
  const before = await js<boolean>("document.getElementById('version-strip').hidden");
  await press("Enter");
  await waitFor(`document.getElementById('version-strip').hidden === ${!before}`, "version bar toggled");
});

await check("Claude hooks: a turn becomes one labelled snapshot; a wrong token is refused", async () => {
  const token = await Bun.file(tokenFile).text();
  const hook = (event: string, body: object, t = token) =>
    fetch(`http://localhost:${port}${url(API.claudeHook, { event })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Underleaf-Token": t },
      body: JSON.stringify(body),
    });
  expect((await hook("prompt", { prompt: "x" }, "wrong")).status === 403, "wrong token accepted");
  expect((await hook("prompt", { prompt: "Make the summary punchier" })).status === 204, "prompt hook failed");
  await replace("Comfortable across the stack", "At home across the stack");
  await Bun.sleep(400);
  expect((await hook("stop", {})).status === 204, "stop hook failed");
  const labels = async () =>
    ((await (await fetch(`http://localhost:${port}${url(API.history, { path: "latex/main.tex" })}`)).json()) as { snapshots: { label: string }[] }).snapshots.map((s) => s.label);
  await until(async () => (await labels()).includes("Claude: Make the summary punchier"), 10_000, "Claude snapshot");
  // Five saves with nothing changed in between: one marker, not five.
  const saves = (await labels()).filter((l) => l.startsWith("Saved as"));
  expect(saves.length === 1 && saves[0] === "Saved as draft.pdf", `save markers: ${saves.join(" | ") || "none"}`);
});

await check("saving after a change leaves a new marker", async () => {
  // Quick open moved to notes.md; back to main.tex, which the hooks check above changed since the last save.
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "main.tex" });
  await press("Enter");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/main.tex' && document.getElementById('status').textContent.startsWith('Built')", "main.tex built", 20_000);
  await press("s", [MOD]);
  const saveMarkers = async () =>
    ((await (await fetch(`http://localhost:${port}${url(API.history, { path: "latex/main.tex" })}`)).json()) as { snapshots: { label: string }[] }).snapshots.filter((s) => s.label.startsWith("Saved as")).length;
  await until(async () => (await saveMarkers()) === 2, 10_000, "a second save marker");
});

await check("won't save while the latest build has failed (the PDF would be older than the source)", async () => {
  const saved = path.join(desktop, "main.pdf");
  await rm(saved);
  const good = await Bun.file(main).text();
  await Bun.write(main, good.replace("\\end{document}", "\\undefinedcommand\n\\end{document}"));
  await waitFor("document.getElementById('status').dataset.state === 'fail' || /error/.test(document.getElementById('status').textContent)", "build failed", 20_000);
  await press("s", [MOD]);
  await waitFor("/build failed/.test(document.getElementById('toast').textContent)", "explains why it didn't save");
  expect(!(await Bun.file(saved).exists()), "saved anyway");
  await Bun.write(main, good);
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "builds again", 20_000);
  // Leave notes.md open: the workspace-switch checks expect it back as the last open file.
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "notes" });
  await press("Enter");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/notes.md'", "notes.md open");
});

const api = (route: string, body: object) =>
  fetch(`http://localhost:${port}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const openFolder = (dir: string) => api(API.workspaceOpen, { dir });
const library = path.join(home, "projects"); // the scratch app-data folder's projects

await check("only projects open from the page; importing refuses underleaf's own folders, without writing to them", async () => {
  const stray = path.join(tmp, "stray");
  await mkdir(stray);
  expect((await openFolder(stray)).status === 400, "a folder that isn't a project was opened");
  const templates = path.join(REPO, "templates", "resume", "files");
  const res = await api(API.projectImport, { dir: templates });
  expect(res.status === 400, `importing templates/resume/files: status ${res.status}`);
  expect(!(await Bun.file(path.join(templates, ".underleaf", "id")).exists()), "an id was written into the template");
});

await check("a project that can't be opened leaves the current one running", async () => {
  const locked = path.join(library, "locked");
  await mkdir(locked, { recursive: true });
  await Bun.write(path.join(locked, "x.tex"), "\\documentclass{article}\n\\begin{document}x\\end{document}\n");
  await chmod(locked, 0o555);
  try {
    const res = await openFolder(locked);
    const body = (await res.json()) as { error?: string };
    expect(res.status === 400 && /can't write/.test(body.error ?? ""), `read-only folder: ${res.status} ${body.error}`);
  } finally {
    await chmod(locked, 0o755);
  }
  // The old workspace still watches its files: a new one shows up in the tree.
  await Bun.write(path.join(latex, "after-refusal.md"), "still here\n");
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'after-refusal.md')", "new file listed", 10_000);
});

// ---------- the source editor ----------
const notes = path.join(latex, "notes.md");
const typeInEditor = async (text: string) => {
  await js("document.querySelector('#editor .cm-content').focus()"); // the cursor starts at the top
  await cdp.send("Input.insertText", { text });
};

await check("text files open in the editor; typing saves the file on its own", async () => {
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/notes.md' && document.getElementById('preview-body').dataset.editor === 'full'", "notes.md in the editor");
  await waitFor("document.querySelector('#editor .cm-content')?.innerText.includes('first')", "its text");
  await typeInEditor("typed in the editor\n");
  await until(async () => (await Bun.file(notes).text()).startsWith("typed in the editor\n"), 10_000, "the edit on disk");
  await waitFor("document.querySelector('.editor-col .editor-state').textContent === 'Saved'", "shows Saved");
});

await check("a change on disk (Claude) reloads the editor when it has no unsaved edits", async () => {
  await Bun.write(notes, "# notes\n\n- rewritten by Claude\n");
  await waitFor("document.querySelector('#editor .cm-content').innerText.includes('rewritten by Claude')", "the new text in the editor", 10_000);
  expect(!(await js<boolean>("!document.querySelector('.editor-col .editor-conflict').hidden")), "asked even though nothing was unsaved");
});

await check("a change on disk while you have unsaved edits asks; Keep mine overwrites it", async () => {
  await typeInEditor("mine\n");
  await Bun.write(notes, "# notes\n\n- Claude again\n"); // lands before the editor's own save
  await waitFor("!document.querySelector('.editor-col .editor-conflict').hidden", "the conflict bar", 10_000);
  expect((await Bun.file(notes).text()).includes("Claude again"), "the editor overwrote the file without asking");
  await click(".editor-col [data-editor-action='keep-mine']");
  // The editor keeps your cursor across a reload, so "mine" lands wherever it was, not necessarily first.
  await until(async () => {
    const disk = await Bun.file(notes).text();
    return disk.includes("mine\n") && !disk.includes("Claude again");
  }, 10_000, "your version on disk");
});

await check("e shows a document's LaTeX in the middle column; ⌘S there saves the file, not the PDF", async () => {
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "main.tex" });
  await press("Enter");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/main.tex' && document.getElementById('status').textContent.startsWith('Built')", "main.tex built", 20_000);
  await focusPreview();
  await press("e");
  await waitFor("document.getElementById('claude-pane').dataset.mid === 'source' && document.querySelector('#source .cm-content')?.innerText.includes('documentclass')", "Source in the middle column", 10_000);
  expect(await js<boolean>("!!document.querySelector('#viewer .pages')"), "the PDF isn't showing in the preview");
  // ⌘S last saved to the Desktop: the PDF there must not be written again.
  const pdfOnDesktop = path.join(desktop, "main.pdf");
  await rm(pdfOnDesktop, { force: true });
  await js("document.querySelector('#source .cm-content').focus()");
  await cdp.send("Input.insertText", { text: "% edited by hand\n" });
  await press("s", [MOD]);
  await until(async () => (await Bun.file(main).text()).startsWith("% edited by hand\n"), 3_000, "⌘S saved the source");
  await waitFor("document.getElementById('status').textContent.startsWith('Built')", "rebuilt", 20_000);
  expect(!(await Bun.file(pdfOnDesktop).exists()), "⌘S in the editor saved the PDF");
  await click("#tab-claude");
  await waitFor("document.getElementById('claude-pane').dataset.mid === 'claude' && document.querySelector('#terminal .xterm-rows')?.offsetParent !== null", "Claude back in the middle");
});

await check("⌃Space e switches Claude and LaTeX even while typing in either; ⌘/ shows every shortcut from anywhere", async () => {
  // The leader key from inside Claude's terminal, then from inside the LaTeX editor (where a plain e is just typed).
  const leaderThen = (key: string) =>
    js(`(() => {
      const t = document.activeElement || window;
      t.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: ${process.platform === "darwin"}, metaKey: false, bubbles: true }));
      t.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }));
    })()`);
  if (process.platform !== "darwin") return; // the synthetic leader above is the macOS one (⌃Space); elsewhere it's Ctrl+Space as "mod"
  await js("document.querySelector('#terminal textarea').focus()");
  await leaderThen("e");
  await waitFor("document.getElementById('claude-pane').dataset.mid === 'source'", "LaTeX in the middle, from inside Claude");
  await waitFor("!!document.activeElement?.closest('#source')", "the LaTeX editor focused");
  await leaderThen("e");
  await waitFor("document.getElementById('claude-pane').dataset.mid === 'claude'", "Claude again, from inside the editor");
  expect(/Shortcuts/.test(await js<string>("document.getElementById('help').textContent")), "no Shortcuts button in the title bar");
  // ⌘/ opens every shortcut from anywhere, even inside Claude (where ? is Claude Code's own help): no ⌃Space first.
  await js("document.querySelector('#terminal textarea').focus()");
  await press("/", [MOD]);
  await waitFor("!document.getElementById('cheatsheet').hidden", "the shortcuts sheet, from inside Claude");
  await press("Escape");
  await waitFor("document.getElementById('cheatsheet').hidden", "the sheet closed");
});

await check("editing on the page: components (a title, a place, a paragraph) edited in place, markup untouched", async () => {
  const paper = path.join(latex, "paper.tex");
  await Bun.write(
    paper,
    "\\documentclass{article}\n\\usepackage{hyperref}\n\\newcommand{\\job}[2]{\\textbf{#1} \\hfill #2}\n\\begin{document}\n\\section{Intro}\n" +
      "The quick brown fox jumps over the lazy dog.\n\n\\job{Engineer}{Acme}\n\nSome \\textbf{bold words} here.\n\n" +
      "This paragraph is long enough to wrap onto a second printed line of the page, so one component covers two lines " +
      "and is edited as a single target that ends with zebra.\n\n" +
      "Boston $|$ \\href{https://example.com/}{example.com} $|$ \\href{mailto:me@example.com}{me@example.com}\n\\end{document}\n",
  );
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'paper.tex')", "paper.tex listed", 10_000);
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "paper.tex" });
  await press("Enter");
  const line = (text: string) => `[...document.querySelectorAll('#viewer .edit-target')].find(l => l.dataset.text.includes(${JSON.stringify(text)}))`;
  const editLine = async (find: string, replace: string) => {
    await waitFor(`!!${line(find)}`, `an editable line with "${find}"`, 30_000);
    await js(`${line(find)}.querySelector('.edit-rect').click()`);
    await waitFor("document.activeElement?.classList.contains('edit-input')", "the text box");
    await js("document.activeElement.select()");
    await cdp.send("Input.insertText", { text: replace });
    await press("Enter");
  };
  const disk = () => Bun.file(paper).text();
  const onDisk = (want: string) =>
    until(async () => (await disk()).includes(want), 10_000, `"${want}" on disk`).catch(async (e) => {
      throw new Error(`${(e as Error).message}; on disk: ${JSON.stringify(await disk())}`);
    });

  await editLine("quick brown fox", "The quick red fox jumps over the lazy cat, 100% sure.");
  await onDisk("The quick red fox jumps over the lazy cat, 100\\% sure.\n");
  await waitFor(`!!${line("quick red fox")}`, "the page redrawn with the edit", 30_000);
  // A macro's arguments are separate components: the title and the place are edited on their own.
  expect(await js<boolean>(`${line("Acme")}.dataset.text === "Acme"`), "the place shares a target with the title");
  await editLine("Acme", "Initech");
  await onDisk("\\job{Engineer}{Initech}");
  await waitFor(`!!${line("Initech")}`, "redrawn", 30_000);
  await editLine("Engineer", "Senior Engineer");
  await onDisk("\\job{Senior Engineer}{Initech}");
  await waitFor(`!!${line("Senior")}`, "redrawn", 30_000);
  // Inside \textbf: only the words change.
  await editLine("bold words", "Some bold text here.");
  await onDisk("Some \\textbf{bold text} here.");
  await waitFor(`!!${line("bold text")}`, "redrawn", 30_000);
  // Joining words across the end of \textbf would cut through it: refused, nothing written.
  const before = await disk();
  await editLine("bold text", "Some bold texthere.");
  await waitFor("/formatting/.test(document.getElementById('toast').textContent)", "explains why it didn't change");
  expect((await disk()) === before, "the file changed anyway");
  // A paragraph that wraps is one target, over both of its lines.
  expect(await js<boolean>(`${line("zebra")}.querySelectorAll('.edit-rect').length >= 2`), "the wrapped paragraph isn't one target over two lines");
  await editLine(
    "zebra",
    "This paragraph is long enough to wrap onto a second printed line of the page, so one component covers two lines and is edited as a single target that ends with giraffe.",
  );
  await onDisk("ends with giraffe.\n");
  // Separators ($|$) split a line into parts; a link's address is edited in the field under the text box.
  await waitFor(`!!${line("giraffe")} && !document.querySelector('.edit-input')`, "redrawn", 30_000);
  expect(await js<boolean>(`${line("Boston")}.dataset.text === "Boston"`), "$|$ didn't split the line into parts");
  const relink = async (find: string, address: string) => {
    await js(`${line(find)}.querySelector('.edit-rect').click()`);
    await waitFor("!!document.querySelector('.edit-links input')", "the link field");
    await js(`(() => { const f = document.querySelector('.edit-links input'); f.focus(); f.select(); })()`);
    await cdp.send("Input.insertText", { text: address });
    await press("Enter");
  };
  await relink("example.com", "https://example.org/");
  await onDisk("\\href{https://example.org/}{example.com}");
  await waitFor(`!!${line("me@example.com")} && !document.querySelector('.edit-links')`, "redrawn", 30_000);
  await relink("me@example.com", "you@example.com");
  await onDisk("\\href{mailto:you@example.com}{me@example.com}");
  expect((await disk()).includes("\\newcommand{\\job}[2]{\\textbf{#1} \\hfill #2}"), "the macro definition changed");
  // Leave notes.md open: the workspace-switch checks expect it back as the last open file.
  await press("p", [MOD]);
  await waitFor("!document.getElementById('palette').hidden", "palette");
  await cdp.send("Input.insertText", { text: "notes" });
  await press("Enter");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/notes.md'", "notes.md open");
});

await check("importing a folder copies it in as a project and switches to it: files, title and Claude's folder", async () => {
  expect((await api(API.projectImport, { dir: other })).status === 200, "the import failed");
  expect(await Bun.file(path.join(other, "other.tex")).exists() && !(await Bun.file(path.join(other, ".underleaf", "id")).exists()), "the original folder was changed");
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'other.tex')", "the other workspace's files", 20_000);
  await waitFor("document.querySelector('#workspace-btn .ws-name').textContent === 'other'", "title bar names it");
  expect(!(await js<boolean>("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'main.tex')")), "old files still listed");
  await waitFor("document.querySelector('#terminal .xterm-rows')?.textContent.includes('fake claude ready in other')", "Claude restarted in the other folder");
});

await check("switching back from the title bar restores that workspace's history and open file", async () => {
  await click("#workspace-btn");
  await waitFor("[...document.querySelectorAll('.menu li .label')].some(l => l.textContent === 'latex')", "recent workspaces listed");
  await js("[...document.querySelectorAll('.menu li')].find(li => li.querySelector('.label')?.textContent === 'latex').click()");
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'main.tex')", "back in the first workspace", 20_000);
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/notes.md'", "its last open file (notes.md) reopened");
});

await check("a copied folder gets its own id and history, starting from the original's", async () => {
  const copy = path.join(library, "latex-copy");
  await cp(latex, copy, { recursive: true }); // like Finder's Duplicate in the library: .underleaf/id comes along
  expect((await openFolder(copy)).status === 200, "couldn't open the copy");
  await waitFor("document.querySelector('#workspace-btn .ws-name')?.textContent === 'latex-copy'", "title bar names the copy", 20_000);
  const idOf = async (dir: string) => (await Bun.file(path.join(dir, ".underleaf", "id")).text()).trim();
  expect((await idOf(copy)) !== (await idOf(latex)), "the copy kept the original's id");
  const labels = ((await (await fetch(`http://localhost:${port}${url(API.history, { path: "latex/main.tex" })}`)).json()) as { snapshots: { label: string }[] }).snapshots.map((s) => s.label);
  expect(labels.includes("Claude: Tighten the bullets"), `the copy's history doesn't start from the original's: ${labels.join(" | ")}`);
});

await check("New project… names an empty project, which offers the templates; starting one fills it and gives Claude its instructions", async () => {
  await click("#workspace-btn");
  await waitFor("[...document.querySelectorAll('.menu li .label')].some(l => l.textContent === 'New project…')", "the menu");
  await js("[...document.querySelectorAll('.menu li')].find(li => li.querySelector('.label')?.textContent === 'New project…').click()");
  await waitFor("!document.getElementById('ask').hidden && document.activeElement?.id === 'ask-input'", "the name prompt");
  await cdp.send("Input.insertText", { text: "Fresh" });
  await press("Enter");
  const fresh = path.join(library, "fresh");
  await waitFor("document.querySelector('#workspace-btn .ws-name')?.textContent === 'Fresh'", "the new project open", 20_000);
  await Bun.write(path.join(fresh, "notes.txt"), "keep me\n"); // something that isn't LaTeX: still counts as empty
  await waitFor("document.querySelectorAll('.template-card').length === 4", "four template cards", 20_000);
  await click(".template-card[data-template='thesis']");
  await waitFor("document.getElementById('preview-title').dataset.path === 'latex/main.tex' && document.getElementById('status').textContent.startsWith('Built')", "main.tex open and built", 30_000);
  for (const f of ["chapters/introduction.tex", "references.bib", ".claude/skills/check-citations/SKILL.md", ".claude/skills/consistent-terminology/SKILL.md"]) {
    expect(await Bun.file(path.join(fresh, f)).exists(), `${f} wasn't copied`);
  }
  expect((await Bun.file(path.join(fresh, "notes.txt")).text()) === "keep me\n", "an existing file was touched");
  const settings = await Bun.file(path.join(fresh, ".claude", "settings.json")).json();
  expect(settings.permissions?.defaultMode === "acceptEdits" && settings.permissions?.deny?.includes("WebFetch"), "template settings and guardrails weren't both kept");
  expect((await Bun.file(path.join(fresh, ".underleaf", "instructions.md")).text()).includes("This workspace: a thesis"), "instructions lack the thesis notes");
  await until(async () => (await Bun.file(argsFile).text().catch(() => "")).includes("--append-system-prompt-file"), 10_000, "Claude restarted with the instructions");
  const again = await fetch(`http://localhost:${port}${API.templateStart}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "article" }) });
  expect(again.status === 409, `a second template over existing .tex files: status ${again.status}`);
});

await check("renaming a project changes its name, not its folder", async () => {
  await click("#workspace-btn");
  await waitFor("[...document.querySelectorAll('.menu li .label')].some(l => l.textContent.startsWith('Rename'))", "Rename in the menu");
  await js("[...document.querySelectorAll('.menu li')].find(li => li.querySelector('.label')?.textContent.startsWith('Rename')).click()");
  await waitFor("document.activeElement?.id === 'ask-input' && document.activeElement.value === 'Fresh'", "the prompt with the current name");
  await cdp.send("Input.insertText", { text: "Thesis draft" });
  await press("Enter");
  await waitFor("document.querySelector('#workspace-btn .ws-name')?.textContent === 'Thesis draft'", "the new name in the title bar");
  expect((await Bun.file(path.join(library, "fresh", ".underleaf", "name")).text()).trim() === "Thesis draft", "the name isn't stored with the project");
});

await check("a resume workspace from before templates keeps its CLAUDE.md import, without a second copy", async () => {
  const { claudeMdImportsInstructions, templateOf } = await import("../src/workspace/templates");
  const old = path.join(tmp, "old-resume");
  await Bun.write(path.join(old, "CLAUDE.md"), "# underleaf workspace\n\n@.underleaf/instructions.md\n@memory/profile.md\n");
  await Bun.write(path.join(old, ".claude", "skills", "tailor-resume", "SKILL.md"), "---\nname: tailor-resume\n---\n");
  expect((await templateOf(old)) === "resume", "not recognized as a resume workspace");
  expect(await claudeMdImportsInstructions(old), "the import wasn't recognized (Claude would get the instructions twice)");
});

await check("a project folder that disappears isn't recreated", async () => {
  const doomed = path.join(library, "doomed");
  await mkdir(doomed, { recursive: true });
  await Bun.write(path.join(doomed, "d.tex"), "\\documentclass{article}\n\\begin{document}d\\end{document}\n");
  expect((await openFolder(doomed)).status === 200, "couldn't open the folder");
  await waitFor("[...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'd.tex')", "its files", 20_000);
  await rename(doomed, path.join(tmp, "doomed-moved")); // as if moved to the trash in Finder
  await waitFor("![...document.querySelectorAll('#tree .row .name')].some(n => n.textContent === 'd.tex')", "files gone from the tree", 10_000);
  await Bun.sleep(1500); // past the 1 s health check (and the brief's debounce)
  expect(!(await Bun.file(doomed).exists()) && !(await stat(doomed).catch(() => null)), "the folder was recreated");
});

await check("no errors in the page", async () => {
  expect(pageErrors.length === 0, pageErrors.join("\n      "));
});

const serverExit = await Promise.race([server.exited, Bun.sleep(0).then(() => null)]);
if (failed) {
  // What the server said last (and whether it was still running): most failures start there.
  console.log(`\nserver ${serverExit === null ? "still running" : `exited with code ${serverExit}`}; its last output:\n${serverLog.slice(-25).join("\n")}`);
}
await cleanup();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
if (failed && !KEEP) console.log("(re-run with --keep to inspect the scratch workspace)");
process.exit(failed ? 1 : 0);

// ---------- helpers ----------

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function until(fn: () => boolean | Promise<boolean>, ms: number, what: string) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await Promise.resolve().then(fn).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function collect(stream: ReadableStream<Uint8Array>, into: string[]) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) into.push(...decoder.decode(chunk).split("\n"));
}

type Cdp = { send: (method: string, params?: object) => Promise<any>; on: (event: string, fn: (params: any) => void) => void };

async function connect(port: number): Promise<Cdp> {
  let pages: { type: string; webSocketDebuggerUrl: string }[] = [];
  await until(async () => {
    pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    return pages.some((p) => p.type === "page");
  }, 15_000, "Chrome");
  const ws = new WebSocket(pages.find((p) => p.type === "page")!.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  let id = 0;
  const pending = new Map<number, (v: any) => void>();
  const listeners = new Map<string, ((p: any) => void)[]>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) pending.get(m.id)?.(m.result ?? m);
    else listeners.get(m.method)?.forEach((fn) => fn(m.params));
  };
  return {
    send: (method, params = {}) =>
      new Promise((resolve) => {
        const i = ++id;
        pending.set(i, resolve);
        ws.send(JSON.stringify({ id: i, method, params }));
      }),
    on: (event, fn) => listeners.set(event, [...(listeners.get(event) ?? []), fn]),
  };
}
