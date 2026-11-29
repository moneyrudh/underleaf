import os from "node:os";
import path from "node:path";
import { copyFile, mkdir, rename, stat } from "node:fs/promises";
import type { SaveDestination, SavePdfResponse, SaveTarget } from "../../shared/protocol";
import { pickSaveFile } from "../workspace/pick";

/**
 * Saving a document's PDF somewhere on your computer. The server writes it, so it works the same in any
 * browser and in the app's window (neither of which lets a page write where you choose). The page only
 * says where: "again" (the file it was saved to last), "ask" (the system's save dialog) or one of your
 * folders; the file saved to becomes what ⌘S saves over. Remembered in .underleaf/saves.json: each document's
 * last file, and every file underleaf wrote for it (those it may replace without asking).
 */

/** Whose Desktop / Downloads / Documents. UNDERLEAF_USER_HOME moves them (the smoke test). */
const USER_HOME = process.env.UNDERLEAF_USER_HOME ?? os.homedir();
const FOLDERS = { desktop: "Desktop", downloads: "Downloads", documents: "Documents" } as const;

const savesFile = (workspace: string) => path.join(workspace, ".underleaf", "saves.json");

type Saves = {
  /** doc → the file ⌘S saves over */
  last: Record<string, string>;
  /** file → the doc it's a PDF of */
  written: Record<string, string>;
};

async function remembered(workspace: string): Promise<Saves> {
  const saved = (await Bun.file(savesFile(workspace)).json().catch(() => null)) as Partial<Saves> | null;
  return { last: saved?.last ?? {}, written: saved?.written ?? {} };
}

const exists = async (p: string) => !!(await stat(p).catch(() => null));

/** A folder as people know it: "Desktop", "~/Thesis/drafts", "/Volumes/USB". */
function where(dir: string): string {
  for (const name of Object.values(FOLDERS)) if (dir === path.join(USER_HOME, name)) return name;
  return dir.startsWith(USER_HOME + path.sep) ? "~" + dir.slice(USER_HOME.length) : dir;
}
const describe = (file: string): SaveTarget => ({ name: path.basename(file), where: where(path.dirname(file)) });

/** Where ⌘S saves this document's PDF, if it was saved before. */
export async function saveTarget(workspace: string, doc: string): Promise<SaveTarget | null> {
  const file = (await remembered(workspace)).last[doc];
  return file ? describe(file) : null;
}

export async function savedFile(workspace: string, doc: string): Promise<string | null> {
  const file = (await remembered(workspace)).last[doc];
  return file && (await exists(file)) ? file : null;
}

/**
 * Write `pdf` (the document's last good build) to the destination. `name` is the PDF's file name
 * ("resume.pdf"). Returns where it went (and the file, for the server), or cancelled / an error.
 */
export async function savePdf(
  workspace: string,
  doc: string,
  pdf: string,
  name: string,
  to: SaveDestination,
): Promise<SavePdfResponse & { file?: string }> {
  if (!(await exists(pdf))) return { error: "There's no PDF to save yet." };
  const saves = await remembered(workspace);
  const last = saves.last[doc];
  const ours = (file: string) => saves.written[file] === doc;
  let file: string | null = null;

  if (to === "again" && last && (await exists(path.dirname(last)))) file = last;
  else if (to === "desktop" || to === "downloads" || to === "documents") {
    const dir = path.join(USER_HOME, FOLDERS[to]);
    await mkdir(dir, { recursive: true });
    file = await freeName(dir, name, ours);
  } else {
    // "ask", or "again" with nowhere to go back to: the save dialog, starting where it was saved last.
    const start = last && (await exists(path.dirname(last))) ? path.dirname(last) : path.join(USER_HOME, FOLDERS.downloads);
    const picked = await pickSaveFile(last ? path.basename(last) : name, (await exists(start)) ? start : USER_HOME);
    if (picked === null) return { cancelled: true };
    if (picked === "unsupported") {
      // No dialog on this system (a Linux without zenity/kdialog): Downloads it is.
      const dir = path.join(USER_HOME, FOLDERS.downloads);
      await mkdir(dir, { recursive: true });
      file = await freeName(dir, name, ours);
    } else file = path.resolve(picked);
  }

  // Beside the target and renamed over it, so nobody ever opens half a PDF.
  const temp = `${file}.underleaf-save`;
  try {
    await copyFile(pdf, temp);
    await rename(temp, file);
  } catch (e) {
    return { error: `Couldn't save to ${where(path.dirname(file))}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` };
  }
  saves.last[doc] = file;
  saves.written[file] = doc;
  await mkdir(path.dirname(savesFile(workspace)), { recursive: true });
  await Bun.write(savesFile(workspace), JSON.stringify(saves, null, 2) + "\n");
  return { ok: true, ...describe(file), file };
}

/**
 * `name` in `dir`, unless a file underleaf didn't write for this document has it: "resume 2.pdf". Saving
 * to the same folder again replaces the document's own earlier copy, never someone else's file.
 */
async function freeName(dir: string, name: string, ours: (file: string) => boolean): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? name : `${stem} ${n}${ext}`);
    if (ours(file) || !(await exists(file))) return file;
  }
}
