import { canCompile } from "./build/compile";
import { checkLatex } from "./build/latex";
import { DEFAULT_DIR, OPEN_BROWSER, START_DIR } from "./server/config";
import { claude } from "./server/clients";
import { flushEditSnapshot } from "./history/snapshots";
import { canonical, libraryStart, openWorkspace, unusable } from "./server/workspace";
import { startServer } from "./server/routes";
import { recentWorkspaces } from "./workspace/registry";

/**
 * Startup. The pieces:
 *   server/     config (args), workspace (the open folder and switching), routes (HTTP + websockets),
 *               clients (tabs and the shared Claude session), watch (files changing), trees (the file tree)
 *   build/      compile (one LaTeX build), builds (per-document queue, last good PDF)
 *   history/    store (git-backed snapshots), snapshots (when they're taken)
 *   workspace/  files (scanning, kinds, watching), templates (starting points, Claude's instructions),
 *               claude-settings + guardrails (hooks, permission rules), registry (recent
 *               folders), pick (the system folder dialog)
 *   claude/     session (the claude CLI in a PTY), brief (workspace.md for Claude)
 * Types and messages shared with the page live in ../shared/.
 */

if (!canCompile()) {
  console.error("No LaTeX engine found (pdflatex / xelatex / lualatex, or tectonic). Run `bun run doctor` for install steps.");
  process.exit(1);
}

// A folder named on the command line opens directly (developer mode); otherwise the library's last project.
const startDir = START_DIR ? await canonical(START_DIR) : await libraryStart();
const problem = startDir === (await canonical(DEFAULT_DIR)) ? null : await unusable(startDir);
if (problem) {
  console.error(problem);
  process.exit(1);
}

checkLatex(); // without TeX, sets Tectonic up (builds wait for it)
await openWorkspace(startDir); // before serving, so every tab connects to an open workspace
const server = startServer();

async function shutdown() {
  claude.stop();
  await flushEditSnapshot();
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);

// Started by the desktop app: go when it does, even if it couldn't say so (force-quit, crash).
const parent = Number(process.env.UNDERLEAF_PARENT_PID);
if (parent) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      void shutdown();
    }
  }, 1000).unref();
}

const url = `http://localhost:${server.port}`;
console.log(`underleaf → ${url}`);

if (OPEN_BROWSER) {
  const opener = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  Bun.spawn([...opener, url], { stdout: "ignore", stderr: "ignore" });
}
