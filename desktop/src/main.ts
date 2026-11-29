import path from "node:path";
import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import { ApplicationMenu, BrowserWindow, PATHS, Utils } from "electrobun/main";

/**
 * The desktop app: a native window around the same underleaf you get from `bun dev`. It starts the
 * compiled server (resources/bin/underleaf-server, built by scripts/app.ts) on a free port and shows
 * its page. Everything else (the library, history, Claude, saving) is the server's, unchanged.
 */

/** What scripts/app.ts put in the bundle: bin/underleaf-server, bin/tectonic, templates/. */
const RESOURCES = path.join(PATHS.RESOURCES_FOLDER, "app");
const SERVER = path.join(RESOURCES, "bin", "underleaf-server");
const LOGS = path.join(os.homedir(), "Library", "Logs", "underleaf");

const LOADING = `<!doctype html><meta charset="utf-8"><style>
  :root { color-scheme: light dark; }
  body { margin: 0; height: 100vh; display: grid; place-items: center; font: 15px -apple-system, system-ui, sans-serif; color: #777; background: Canvas; }
</style><body>Starting underleaf…</body>`;

/**
 * An app opened from Finder gets a bare PATH (/usr/bin:/bin:…), without Homebrew, TeX or the claude
 * command. Ask your login shell for the one your terminal has, so underleaf finds what it finds there.
 */
function loginPath(): string {
  const shell = process.env.SHELL || "/bin/zsh";
  const mark = "__UNDERLEAF_PATH__";
  const out = Bun.spawnSync([shell, "-ilc", `printf '${mark}%s${mark}' "$PATH"`], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 5000 });
  const found = new TextDecoder().decode(out.stdout).split(mark)[1];
  const usual = ["/opt/homebrew/bin", "/usr/local/bin", "/Library/TeX/texbin", path.join(os.homedir(), ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const parts = [...(found || process.env.PATH || "").split(":"), ...usual].filter(Boolean);
  return [...new Set(parts)].join(":");
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

function log(line: string) {
  try {
    mkdirSync(LOGS, { recursive: true });
    appendFileSync(path.join(LOGS, "server.log"), line);
  } catch {}
}

const win = new BrowserWindow({ title: "underleaf", html: LOADING, frame: { width: 1440, height: 900 } });

ApplicationMenu.setApplicationMenu([
  {
    label: "underleaf",
    submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "showAll" }, { type: "separator" }, { role: "quit" }],
  },
  // The Edit menu is what makes ⌘C / ⌘V / ⌘A / ⌘Z work in a Mac web view.
  {
    label: "Edit",
    submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }],
  },
  { label: "View", submenu: [{ role: "toggleFullScreen" }] },
  { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "close" }] },
]);

const port = freePort();
log(`\n--- ${new Date().toISOString()} starting on port ${port}\n`);
const server = Bun.spawn([SERVER, "--port", String(port), "--no-open"], {
  env: { ...process.env, PATH: loginPath(), UNDERLEAF_RESOURCES: RESOURCES, UNDERLEAF_PARENT_PID: String(process.pid) },
  stdout: "pipe",
  stderr: "pipe",
});

/** Copy the server's output to the log; resolve once it says it's listening (or has exited). */
async function follow(stream: ReadableStream<Uint8Array>, onReady?: () => void) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    log(text);
    if (onReady && text.includes("underleaf →")) onReady();
  }
}
const ready = new Promise<boolean>((resolve) => {
  void follow(server.stdout, () => resolve(true));
  void server.exited.then(() => resolve(false));
});
void follow(server.stderr);

if (await ready) {
  win.webview.loadURL(`http://localhost:${port}/`);
} else {
  await Utils.showMessageBox({
    type: "error",
    title: "underleaf couldn't start",
    message: "underleaf couldn't start.",
    detail: `What it printed is in ${path.join(LOGS, "server.log")}.`,
    buttons: ["Quit"],
  });
  Utils.quit(1);
}

// The server also notices on its own when this process is gone (UNDERLEAF_PARENT_PID).
process.on("exit", () => server.kill());
void server.exited.then(() => Utils.quit(0));
