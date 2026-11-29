/** Data types used by both the server (src/) and the page (public/). */

// ---------- files ----------

/** doc = a .tex with \documentclass (compilable); tex = an \input'd fragment. */
export type Kind = "doc" | "tex" | "pdf" | "image" | "text" | "other";
export type FileNode = { type: "file"; name: string; path: string; kind: Kind; size: number; mtime: number };
export type DirNode = { type: "dir"; name: string; path: string; children: TreeNode[] };
export type TreeNode = FileNode | DirNode;

// ---------- builds ----------

export const ENGINES = ["pdflatex", "xelatex", "lualatex"] as const;
export type Engine = (typeof ENGINES)[number];
/** What built a document: one of your TeX installation's engines, or Tectonic (bundled with the app). */
export type Compiler = Engine | "tectonic";

/**
 * Whether LaTeX can build without waiting. Only ever not "ready" when Tectonic stands in for a TeX
 * installation: setting up the first time, or a build downloading files it hasn't needed before.
 */
export type LatexStatus =
  | { state: "ready" }
  | { state: "setting-up"; files: number; latest?: string }
  | { state: "fetching"; files: number; latest?: string }
  | { state: "failed"; message: string };

export type Diagnostic = {
  severity: "error" | "warning";
  file?: string;
  line?: number;
  message: string;
};

// ---------- version history ----------

export type SnapshotKind = "init" | "edit" | "claude" | "export" | "restore";
export type SnapshotAuthor = "You" | "Claude" | "underleaf";

export type Snapshot = {
  id: string;
  time: number; // unix ms
  author: SnapshotAuthor;
  kind: SnapshotKind;
  label: string;
  path?: string; // the file's workspace-relative path at this snapshot (it may have been renamed since)
};

// ---------- Claude ----------

/** How a Claude session starts: pick up the latest conversation, start fresh, or show Claude's picker. */
export const CLAUDE_STARTS = ["continue", "new", "resume"] as const;
export type ClaudeStart = (typeof CLAUDE_STARTS)[number];

/** A starting point for a new workspace (templates/<name>/template.json). */
export type TemplateInfo = { name: string; title: string; description: string };
