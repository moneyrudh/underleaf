import type { ClaudeStart, Compiler, Diagnostic, DirNode, LatexStatus, Snapshot, TemplateInfo } from "./types";

/**
 * Everything the server and the page say to each other: URLs, websocket messages, and
 * request/response bodies. Both sides import this file, so a change here is checked on both.
 */

// ---------- URLs ----------

export const API = {
  /** GET ?doc=&v= — the latest good PDF of a document (`&download` to save it). */
  pdf: "/api/pdf",
  /** GET ?path= — a file from the tree (`&download` to save it). */
  file: "/api/file",
  /** POST SaveFileRequest → SaveFileResponse — write a text file from the editor. */
  fileSave: "/api/file/save",
  /** POST SavePdfRequest → SavePdfResponse — write a document's PDF to a folder on your computer (and mark it in its history). */
  savePdf: "/api/save-pdf",
  /** GET ?doc= → SaveTargetResponse — where ⌘S saves this document's PDF, if it was saved before. */
  saveTarget: "/api/save-pdf/target",
  /** POST { doc } → { ok } — show the PDF saved last for this document in Finder / Explorer. */
  saveReveal: "/api/save-pdf/reveal",
  /** POST OpenWorkspaceRequest → OpenWorkspaceResponse — switch to another project (a library project, or a folder opened before). */
  workspaceOpen: "/api/workspace/open",
  /** POST NewProjectRequest → OpenWorkspaceResponse — a new, empty project in the library, opened. */
  projectNew: "/api/projects/new",
  /** POST NewProjectRequest → OpenWorkspaceResponse — rename the open project (its folder stays put). */
  projectRename: "/api/projects/rename",
  /** POST ImportRequest → PickFolderResponse — copy a folder into the library (the system's folder dialog when no `dir`) and open it. */
  projectImport: "/api/projects/import",
  /** POST → OpenWorkspaceResponse — show the open project's folder in Finder / Explorer. */
  projectReveal: "/api/projects/reveal",
  /** POST → 204 — try setting LaTeX up again after it failed; everything is rebuilt once it works. */
  latexRetry: "/api/latex/retry",
  /** GET → TemplatesResponse — the templates, and whether this workspace can start from one. */
  templates: "/api/templates",
  /** POST StartTemplateRequest → StartTemplateResponse — fill an empty workspace from a template. */
  templateStart: "/api/templates/start",
  /** GET ?path= → HistoryResponse — a file's versions, newest first. */
  history: "/api/history",
  /** GET ?commit=&path= — a file as it was at a snapshot. */
  historyFile: "/api/history/file",
  /** GET ?commit=&path= — a document compiled as it was at a snapshot (422 + HistoryPdfError if it doesn't compile). */
  historyPdf: "/api/history/pdf",
  /** POST RestoreRequest → RestoreResponse. */
  historyRestore: "/api/history/restore",
  /** POST ?event=prompt|stop — Claude Code hooks (needs the X-Underleaf-Token header). */
  claudeHook: "/api/hooks/claude",
} as const;

export const SOCKETS = {
  /** Tree, build and history events (ServerMessage / ClientMessage). */
  app: "/ws",
  /** The Claude terminal: raw terminal bytes down, ClaudeClientMessage up. */
  claude: "/claude",
} as const;

/** A URL with query parameters; undefined values are left out. */
export function url(route: string, params: Record<string, string | number | boolean | undefined> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === true) query.set(key, "");
    else if (value !== undefined && value !== false) query.set(key, String(value));
  }
  const q = query.toString().replace(/=(&|$)/g, "$1"); // flags read better as "&download" than "&download="
  return q ? `${route}?${q}` : route;
}

// ---------- websocket: server → page (/ws) ----------

export type TreeMessage = { type: "tree"; trees: DirNode[]; docs: string[]; roots: Record<string, string>; history: boolean };
export type HistoryMessage = { type: "history" }; // a snapshot was taken: refresh the version list
export type CompilingMessage = { type: "compiling"; doc: string };
export type CompiledMessage = {
  type: "compiled";
  doc: string;
  ok: boolean;
  engine: Compiler;
  ms: number;
  pages: number;
  diagnostics: Diagnostic[];
  pdf: string | null; // the latest good PDF, or null if it has never compiled
};
/** Which folder is open, sent on connect and whenever it changes. A tab reloads when the id changes. */
/**
 * `projects`: what the switcher lists, most recently used first (every library project, and folders
 * opened in developer mode). `inLibrary`: the open project is one of underleaf's own (it can be renamed).
 */
export type WorkspaceMessage = { type: "workspace"; id: string; dir: string; name: string; inLibrary: boolean; projects: { dir: string; name: string }[] };
/** LaTeX setting itself up (or downloading for a build), on connect and whenever it changes. */
export type LatexMessage = { type: "latex"; status: LatexStatus };
export type ServerMessage = WorkspaceMessage | TreeMessage | HistoryMessage | CompilingMessage | CompiledMessage | LatexMessage;

// ---------- websocket: page → server ----------

/** On /ws: which document this tab shows (it then gets that document's build events). */
export type ClientMessage = { type: "open"; doc: string } | { type: "close" };

/** On /claude: keystrokes, terminal size, and restarts. */
export type ClaudeClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "restart"; start: ClaudeStart };

// ---------- request / response bodies ----------

/**
 * Where to save: over the file it was saved to last ("again"; asks when there's none), the system's save
 * dialog ("ask"), or straight into one of your folders. The page never names a path itself.
 */
export const SAVE_DESTINATIONS = ["again", "ask", "desktop", "downloads", "documents"] as const;
export type SaveDestination = (typeof SAVE_DESTINATIONS)[number];
export type SavePdfRequest = { doc: string; to: SaveDestination };
/** `where` is the folder for people: "Desktop", or a path shortened with ~. */
export type SaveTarget = { name: string; where: string };
export type SavePdfResponse = ({ ok: true } & SaveTarget) | { cancelled: true } | { error: string };
export type SaveTargetResponse = { target: SaveTarget | null };
export type SaveRevealRequest = { doc: string };

export type OpenWorkspaceRequest = { dir: string };
export type NewProjectRequest = { name: string };
/** `dir`: copy this folder; without it, the server shows its folder dialog. */
export type ImportRequest = { dir?: string };
export type OpenWorkspaceResponse = { ok: true } | { error: string };
export type PickFolderResponse = { ok: true; dir: string } | { cancelled: true } | { error: string };

/**
 * `base`: the SHA-256 (hex, of the UTF-8 text) of the version the editor started from. The save is refused
 * with `conflict` when the file on disk is no longer that version (Claude or another editor changed it);
 * null overwrites whatever is there.
 */
export type SaveFileRequest = { path: string; text: string; base: string | null };
export type SaveFileResponse = { ok: true; hash: string } | { conflict: true; text: string; hash: string } | { error: string };

/** `canStart`: the workspace has no .tex files yet, so a template can fill it. */
export type TemplatesResponse = { templates: TemplateInfo[]; canStart: boolean };
export type StartTemplateRequest = { name: string };
/** `open`: the tree path of the document to open first ("latex/main.tex"). */
export type StartTemplateResponse = { ok: true; open: string } | { error: string };

export type HistoryResponse = { enabled: boolean; snapshots: Snapshot[] };
export type HistoryPdfError = { error: string; diagnostics: Diagnostic[] };

export type RestoreRequest = { commit: string; path: string; target: string };
export type RestoreResponse = { ok: true; changed: boolean } | { error: string };
