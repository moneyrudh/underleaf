import type { Server } from "bun";
import path from "node:path";
import index from "../../public/index.html";
// pdf.js's worker: embedded in the compiled app (a file import), read from node_modules from a checkout.
import workerPath from "pdfjs-dist/build/pdf.worker.min.mjs" with { type: "file" };
import { PORT } from "./config";
import { buildAll, current, importFolder, newProject, renameCurrent, startFromTemplate, tryOpenWorkspace, workspaceMessage } from "./workspace";
import { reveal } from "../workspace/library";
import { savedFile, savePdf, saveTarget } from "../build/save";
import { latexStatus, onLatexStatus, retryLatexSetup } from "../build/latex";
import { isEmptyWorkspace, listTemplates } from "../workspace/templates";
import { pickFolder } from "../workspace/pick";
import { build, compiledMessage, goodPdfOf, isStale, relDoc, stateOf } from "../build/builds";
import { appClients, broadcast, claude, HOOK_TOKEN, setLastOpened, type WsData } from "./clients";
import { buildSnapshot, cancelEditSnapshot, history, onClaudeHook, snapshot } from "../history/snapshots";
import { docs, scheduleBrief, treeMessage } from "./trees";
import type { HistoryStore } from "../history/store";
import { CONTENT_TYPES, kindOf, resolveTreePath } from "../workspace/files";
import { rename } from "node:fs/promises";
import { CLAUDE_STARTS } from "../../shared/types";
import {
  API,
  SOCKETS,
  type ClaudeClientMessage,
  type ClientMessage,
  type ImportRequest,
  type NewProjectRequest,
  type OpenWorkspaceRequest,
  type OpenWorkspaceResponse,
  type PickFolderResponse,
  type SaveFileRequest,
  type SaveFileResponse,
  type StartTemplateRequest,
  type StartTemplateResponse,
  type TemplatesResponse,
  SAVE_DESTINATIONS,
  type LatexMessage,
  type SaveDestination,
  type SavePdfRequest,
  type SavePdfResponse,
  type SaveRevealRequest,
  type SaveTargetResponse,
  type HistoryPdfError,
  type HistoryResponse,
  type RestoreRequest,
  type RestoreResponse,
} from "../../shared/protocol";

/** HTTP routes and websockets. Everything is local-only: see trusted(). */

// Workspace-relative path inside latex/, with no way to climb out of it.
const safeRel = (p: string | null) =>
  p && !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes("..") ? p : null;
const safeCommit = (c: string | null) => (c && /^[0-9a-f]{7,40}$/.test(c) ? c : null);

/** Saves are recorded one at a time, so two quick saves can't both decide there's no marker yet. */
let saveQueue: Promise<unknown> = Promise.resolve();
function oneSaveAtATime(fn: () => Promise<Response>): Promise<Response> {
  const next = saveQueue.then(fn, fn);
  saveQueue = next.catch(() => {});
  return next;
}

async function saveDocPdf(req: Request, server: Server<WsData>): Promise<Response> {
  if (!trusted(req)) return forbidden();
  const { doc, to } = (await req.json().catch(() => ({}))) as Partial<SavePdfRequest>;
  if (!doc || !docs.includes(doc) || !SAVE_DESTINATIONS.includes(to as SaveDestination)) {
    return Response.json({ error: "Bad request" } satisfies SavePdfResponse, { status: 400 });
  }
  server.timeout(req, 0); // a save dialog stays open as long as you browse
  const name = `${path.basename(doc, ".tex")}.pdf`;
  const { file, ...result } = await savePdf(current().dir, doc, goodPdfOf(doc), name, to!);
  // The marker is recorded after answering (the file is what you're waiting for), but still in the queue,
  // so the next save sees it.
  if (file) void oneSaveAtATime(() => markSaved(doc, path.basename(file)));
  return Response.json(result satisfies SavePdfResponse);
}

/**
 * An empty commit marks the moment: "the version I sent" stays findable in the file's history.
 * Saving again with nothing changed since the last save adds nothing, so repeated saves don't
 * fill the timeline. "Changed" covers every file: an \input chapter changes the PDF too.
 */
async function markSaved(doc: string, name: string): Promise<Response> {
  const lastSave = history ? (await history.log(relDoc(doc))).find((s) => s.kind === "export") : undefined;
  const unchanged = !!lastSave && (await history!.unchangedSince(lastSave.id));
  if (!unchanged) await snapshot({ kind: "export", author: "You", label: `Saved as ${name}`, allowEmpty: true, about: relDoc(doc) });
  return new Response(null, { status: 204 });
}

const EDITABLE = new Set(["doc", "tex", "text"]);
const MAX_EDIT_BYTES = 5 * 1024 * 1024;
const sha256 = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/**
 * Write a file from the editor, unless it changed on disk since the editor's version (`base`):
 * then answer with what's there now, so the page can offer to reload or keep its own.
 * Written beside the file and renamed over it, so nothing ever reads half a file. The watcher
 * turns the write into a rebuild and a "You edited" snapshot like any other change.
 */
async function saveFile(req: Request): Promise<Response> {
  if (!trusted(req)) return forbidden();
  const { path: treePath, text, base } = (await req.json().catch(() => ({}))) as Partial<SaveFileRequest>;
  const bad = (error: string, status = 400) => Response.json({ error } satisfies SaveFileResponse, { status });
  if (typeof treePath !== "string" || typeof text !== "string" || (base !== null && typeof base !== "string")) return bad("Bad request");
  if (Buffer.byteLength(text) > MAX_EDIT_BYTES) return bad("That file is too big to edit here.", 413);
  const abs = await resolveTreePath(current().roots, treePath);
  if (!abs) return bad("That file isn't in this workspace anymore.", 404);
  if (!EDITABLE.has(await kindOf(abs))) return bad("Only text files can be edited here.");

  const disk = new Uint8Array(await Bun.file(abs).arrayBuffer());
  const diskHash = sha256(disk);
  if (base !== null && base !== diskHash) {
    return Response.json({ conflict: true, text: new TextDecoder().decode(disk), hash: diskHash } satisfies SaveFileResponse, { status: 409 });
  }
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.underleaf-save`); // hidden: the watcher ignores it
  await Bun.write(tmp, text);
  await rename(tmp, abs);
  return Response.json({ ok: true, hash: sha256(text) } satisfies SaveFileResponse);
}

// The server can drive a shell-capable agent, so only talk to pages served by
// this server: reject foreign Origins (cross-site requests) and Hosts (DNS rebinding).
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
function trusted(req: Request) {
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");
  return !!host && ALLOWED_HOSTS.has(host) && (!origin || ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, "")));
}
const forbidden = () => new Response("Forbidden", { status: 403 });


onLatexStatus((status) => broadcast({ type: "latex", status }));

export function startServer() {
  return Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: PORT,
    // Bun's dev mode (HMR + browser errors echoed to this terminal) is only useful when
    // hacking on underleaf's UI; otherwise it relays noise from browser extensions.
    development: process.env.UNDERLEAF_DEV === "1",
    routes: {
      "/": index,
      "/pdf.worker.mjs": () => new Response(Bun.file(workerPath), { headers: { "Content-Type": "text/javascript" } }),

      [API.pdf]: (req: Request) => {
        if (!trusted(req)) return forbidden();
        const url = new URL(req.url);
        const doc = url.searchParams.get("doc") ?? "";
        if (!docs.includes(doc) || stateOf(doc).version === 0) return new Response("Not compiled", { status: 404 });
        const filename = path.basename(doc, ".tex") + ".pdf";
        const disposition = url.searchParams.has("download") ? "attachment" : "inline";
        return new Response(Bun.file(goodPdfOf(doc)), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": `${disposition}; filename="${filename}"`,
            "Cache-Control": "no-store",
          },
        });
      },

      [API.file]: async (req: Request) => {
        if (!trusted(req)) return forbidden();
        const url = new URL(req.url);
        const abs = await resolveTreePath(current().roots, url.searchParams.get("path") ?? "");
        if (!abs) return new Response("Not found", { status: 404 });
        const ext = path.extname(abs).toLowerCase();
        const headers: Record<string, string> = {
          "Content-Type": CONTENT_TYPES[ext] ?? "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          // SVGs can carry scripts; never let a served file run in our origin.
          "Content-Security-Policy": "sandbox",
        };
        if (url.searchParams.has("download")) headers["Content-Disposition"] = `attachment; filename="${path.basename(abs)}"`;
        return new Response(Bun.file(abs), { headers });
      },

      [API.fileSave]: {
        POST: (req: Request) => oneSaveAtATime(() => saveFile(req)),
      },

      [API.claudeHook]: {
        POST: async (req: Request) => {
          if (!trusted(req) || req.headers.get("x-underleaf-token") !== HOOK_TOKEN) return forbidden();
          const event = new URL(req.url).searchParams.get("event") ?? "";
          await onClaudeHook(event, await req.json().catch(() => ({})));
          return new Response(null, { status: 204 }); // empty body: nothing gets added to Claude's context
        },
      },

      [API.history]: (req: Request) => {
        if (!trusted(req)) return forbidden();
        const treePath = new URL(req.url).searchParams.get("path") ?? "";
        const rel = safeRel(treePath.startsWith("latex/") ? treePath.slice("latex/".length) : null);
        if (!history || !rel) return Response.json({ enabled: history !== null, snapshots: [] } satisfies HistoryResponse);
        return history.log(rel).then((snapshots) => Response.json({ enabled: true, snapshots } satisfies HistoryResponse));
      },

      [API.historyFile]: async (req: Request) => {
        if (!trusted(req)) return forbidden();
        const url = new URL(req.url);
        const commit = safeCommit(url.searchParams.get("commit"));
        const rel = safeRel(url.searchParams.get("path"));
        if (!history || !commit || !rel) return new Response("Not found", { status: 404 });
        const bytes = await history.readFile(commit, rel).catch(() => null);
        if (!bytes) return new Response("Not found", { status: 404 });
        const type = CONTENT_TYPES[path.extname(rel).toLowerCase()] ?? "text/plain; charset=utf-8";
        return new Response(bytes, { headers: { "Content-Type": type, "Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=31536000, immutable" } });
      },

      [API.historyPdf]: async (req: Request) => {
        if (!trusted(req)) return forbidden();
        const url = new URL(req.url);
        const commit = safeCommit(url.searchParams.get("commit"));
        const rel = safeRel(url.searchParams.get("path"));
        if (!history || !commit || !rel?.endsWith(".tex")) return new Response("Not found", { status: 404 });
        const result = await buildSnapshot(commit, rel);
        if (!result?.ok) {
          return Response.json({ error: "This version doesn't compile", diagnostics: result?.diagnostics ?? [] } satisfies HistoryPdfError, { status: 422 });
        }
        return new Response(Bun.file(result.pdfPath), {
          headers: { "Content-Type": "application/pdf", "Cache-Control": "private, max-age=31536000, immutable" },
        });
      },

      [API.historyRestore]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const body = (await req.json().catch(() => ({}))) as Partial<RestoreRequest>;
          const commit = safeCommit(body.commit ?? null);
          const from = safeRel(body.path ?? null);
          const to = safeRel(body.target?.startsWith("latex/") ? body.target.slice("latex/".length) : null);
          if (!history || !commit || !from || !to) return Response.json({ error: "Bad request" } satisfies RestoreResponse, { status: 400 });
          cancelEditSnapshot();
          let result: Awaited<ReturnType<HistoryStore["restore"]>>;
          try {
            result = await history.restore(commit, from, to);
          } catch (e) {
            return Response.json({ error: (e as Error).message } satisfies RestoreResponse, { status: 404 });
          }
          if (result === "unchanged") return Response.json({ ok: true, changed: false } satisfies RestoreResponse);
          broadcast({ type: "history" });
          return Response.json({ ok: true, changed: true } satisfies RestoreResponse);
        },
      },

      [API.latexRetry]: {
        POST: (req: Request) => {
          if (!trusted(req)) return forbidden();
          void retryLatexSetup().then((ok) => ok && buildAll());
          return new Response(null, { status: 204 });
        },
      },

      [API.savePdf]: {
        POST: (req: Request, server: Server<WsData>) => oneSaveAtATime(() => saveDocPdf(req, server)),
      },
      [API.saveTarget]: {
        GET: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const doc = new URL(req.url).searchParams.get("doc") ?? "";
          return Response.json({ target: docs.includes(doc) ? await saveTarget(current().dir, doc) : null } satisfies SaveTargetResponse);
        },
      },
      [API.saveReveal]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const { doc } = (await req.json().catch(() => ({}))) as Partial<SaveRevealRequest>;
          const file = doc && docs.includes(doc) ? await savedFile(current().dir, doc) : null;
          if (!file) return Response.json({ error: "That PDF isn't where it was saved anymore." }, { status: 404 });
          reveal(file, true);
          return Response.json({ ok: true });
        },
      },

      [API.workspaceOpen]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const { dir } = (await req.json().catch(() => ({}))) as Partial<OpenWorkspaceRequest>;
          const problem = typeof dir === "string" && dir ? await tryOpenWorkspace(path.resolve(dir)) : "Bad request";
          if (problem) return Response.json({ error: problem } satisfies OpenWorkspaceResponse, { status: 400 });
          return Response.json({ ok: true } satisfies OpenWorkspaceResponse);
        },
      },

      [API.templates]: async (req: Request) => {
        if (!trusted(req)) return forbidden();
        return Response.json({ templates: await listTemplates(), canStart: await isEmptyWorkspace(current().dir).catch(() => false) } satisfies TemplatesResponse);
      },

      [API.templateStart]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const { name } = (await req.json().catch(() => ({}))) as Partial<StartTemplateRequest>;
          if (typeof name !== "string") return Response.json({ error: "Bad request" } satisfies StartTemplateResponse, { status: 400 });
          try {
            return Response.json({ ok: true, open: await startFromTemplate(name) } satisfies StartTemplateResponse);
          } catch (e) {
            return Response.json({ error: (e as Error).message } satisfies StartTemplateResponse, { status: 409 });
          }
        },
      },

      [API.projectNew]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const { name } = (await req.json().catch(() => ({}))) as Partial<NewProjectRequest>;
          const problem = await newProject(name);
          if (problem) return Response.json({ error: problem } satisfies OpenWorkspaceResponse, { status: 400 });
          return Response.json({ ok: true } satisfies OpenWorkspaceResponse);
        },
      },

      [API.projectRename]: {
        POST: async (req: Request) => {
          if (!trusted(req)) return forbidden();
          const { name } = (await req.json().catch(() => ({}))) as Partial<NewProjectRequest>;
          const problem = await renameCurrent(name);
          if (problem) return Response.json({ error: problem } satisfies OpenWorkspaceResponse, { status: 400 });
          return Response.json({ ok: true } satisfies OpenWorkspaceResponse);
        },
      },

      [API.projectImport]: {
        POST: async (req: Request, server: Server<WsData>) => {
          if (!trusted(req)) return forbidden();
          const { dir } = (await req.json().catch(() => ({}))) as Partial<ImportRequest>;
          let source = typeof dir === "string" && dir ? path.resolve(dir) : null;
          if (!source) {
            server.timeout(req, 0); // the dialog stays open as long as you browse; Bun would cut the request at 10 s
            const choice = await pickFolder();
            if (choice === null) return Response.json({ cancelled: true } satisfies PickFolderResponse);
            if (choice === "unsupported") return Response.json({ error: "No folder dialog on this system." } satisfies PickFolderResponse, { status: 501 });
            source = choice;
          }
          const problem = await importFolder(source);
          if (problem) return Response.json({ error: problem } satisfies PickFolderResponse, { status: 400 });
          return Response.json({ ok: true, dir: current().dir } satisfies PickFolderResponse);
        },
      },

      [API.projectReveal]: {
        POST: (req: Request) => {
          if (!trusted(req)) return forbidden();
          reveal(current().dir, false);
          return Response.json({ ok: true } satisfies OpenWorkspaceResponse);
        },
      },
    },

    fetch(req, server) {
      const { pathname } = new URL(req.url);
      if (pathname === SOCKETS.app || pathname === SOCKETS.claude) {
        if (!trusted(req)) return forbidden();
        if (server.upgrade(req, { data: { channel: pathname === SOCKETS.app ? "app" : "claude" } })) return;
      }
      return new Response("Not found", { status: 404 });
    },

    websocket: {
      open(ws) {
        if (ws.data.channel === "claude") return claude.attach(ws);
        appClients.add(ws);
        // Which folder first (the page scopes its saved state by it), then its files.
        workspaceMessage().then((msg) => {
          ws.send(JSON.stringify(msg));
          ws.send(JSON.stringify(treeMessage()));
          ws.send(JSON.stringify({ type: "latex", status: latexStatus() } satisfies LatexMessage));
        });
      },
      message(ws, raw) {
        if (ws.data.channel === "claude") {
          const msg = JSON.parse(String(raw)) as ClaudeClientMessage;
          if (msg.type === "input") claude.input(String(msg.data));
          else if (msg.type === "resize") claude.resize(Number(msg.cols), Number(msg.rows));
          else if (msg.type === "restart") claude.restart(CLAUDE_STARTS.includes(msg.start) ? msg.start : "new");
          return;
        }
        const msg = JSON.parse(String(raw)) as ClientMessage;
        if (msg.type === "open" && docs.includes(msg.doc)) {
          ws.data.doc = msg.doc;
          setLastOpened(msg.doc);
          scheduleBrief();
          const s = stateOf(msg.doc);
          if (s.last) ws.send(JSON.stringify(compiledMessage(msg.doc)));
          // Rebuild only if something changed since the last build: an identical rebuild would
          // re-render the same PDF (a second flash) for nothing.
          if (isStale(msg.doc)) build(msg.doc); // a running build reports to this tab anyway
        } else if (msg.type === "close") {
          ws.data.doc = undefined;
        }
      },
      close(ws) {
        if (ws.data.channel === "claude") claude.detach(ws);
        else appClients.delete(ws);
      },
    },
  });
}
