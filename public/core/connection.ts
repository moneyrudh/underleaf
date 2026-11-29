import * as preview from "../preview/preview";
import { onTree } from "../files/open";
import { versions } from "../history/versions";
import { diffView } from "../compare/compare";
import { state, ui } from "./state";
import { $, escapeHtml, setStorageScope, STORED, storage } from "./util";
import { showWorkspace } from "../files/workspaces";
import { showLatexStatus } from "../ui/latex-bar";
import { SOCKETS, type ClientMessage, type ServerMessage } from "../../shared/protocol";

let ws: WebSocket;

export function connect() {
  ws = new WebSocket(`ws://${location.host}${SOCKETS.app}`);
  ws.onopen = () => {
    $("connection").hidden = true;
    if (state.selected?.kind === "doc") send({ type: "open", doc: state.selected.path }); // resubscribe after a reconnect
  };
  ws.onmessage = (e) => handle(JSON.parse(e.data) as ServerMessage);
  ws.onclose = () => {
    $("connection").hidden = false;
    setTimeout(connect, 1000);
  };
}

export function send(msg: ClientMessage) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function handle(msg: ServerMessage) {
  if (msg.type === "workspace") {
    // Another folder was opened (here or in another tab): start fresh in it.
    if (state.workspace && state.workspace.id !== msg.id) return location.reload();
    if (!state.workspace) {
      setStorageScope(msg.id);
      state.recent = JSON.parse(storage(STORED.recent) ?? "[]");
    }
    state.workspace = msg;
    showWorkspace();
    return;
  }
  if (msg.type === "tree") {
    state.roots = msg.roots;
    state.historyEnabled = msg.history;
    onTree(msg.trees);
    versions.setFile(state.selected?.path ?? null, state.historyEnabled);
    return;
  }
  if (msg.type === "history") return void versions.refresh();
  if (msg.type === "latex") return showLatexStatus(msg.status);
  const selected = state.selected;
  if (!selected || msg.doc !== selected.path) return;
  state.build = msg.type === "compiling" ? "running" : msg.ok ? "ok" : "failed";

  // Comparing: a live side follows the build, and nothing else on screen changes.
  if (diffView.active) {
    if (msg.type === "compiled") {
      state.lastPdf = msg.pdf;
      diffView.livePdf(msg.doc, msg.pdf);
    }
    return;
  }

  // While an earlier version is on screen, keep tracking the live build but don't replace the view.
  if (msg.type === "compiling") return versions.viewing ? undefined : preview.setStatus("Building…", "busy");
  if (versions.viewing) {
    state.lastPdf = msg.pdf;
    return;
  }

  const errors = msg.diagnostics.filter((d) => d.severity === "error").length;
  if (msg.ok) {
    const seconds = msg.ms < 10_000 ? (msg.ms / 1000).toFixed(1) : Math.round(msg.ms / 1000);
    preview.setStatus(`Built in ${seconds} s · ${msg.pages} page${msg.pages === 1 ? "" : "s"}`, "ok", `Compiled with ${msg.engine} in ${msg.ms} ms`);
  } else {
    preview.setStatus(
      `${errors || 1} error${errors > 1 ? "s" : ""}`,
      "fail",
      msg.pdf ? "The build failed. Showing the last PDF that built; the errors are in Logs (L)." : "The build failed. The errors are in Logs (L).",
    );
    preview.openLogs(); // surface errors the moment they happen
  }
  preview.showDiagnostics(msg.diagnostics);

  state.lastPdf = msg.pdf;
  ui.exportButton.disabled = !msg.pdf;
  if (msg.pdf) {
    preview.showPdf(msg.pdf, { stale: !msg.ok, editable: msg.ok }); // only a good, current build is edited on the page
  } else {
    preview.showMessage(`<strong>${escapeHtml(selected.name)}</strong> hasn't compiled yet — check the logs.`);
  }
}
