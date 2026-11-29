import { API, url, type SaveDestination, type SavePdfRequest, type SavePdfResponse, type SaveRevealRequest, type SaveTarget, type SaveTargetResponse } from "../../shared/protocol";
import { state, ui } from "../core/state";
import { $, fileManager, replay, toast } from "../core/util";

/**
 * Saving a document's PDF where you want it. The server writes the file (a page can't, in the app's
 * window or most browsers); this side only says where.
 *   Save PDF (⌘S)              over the file you last saved this document to; the first time, Save As.
 *   Save As… (⌘⇧S)             the system's save dialog; the chosen file becomes what ⌘S saves over.
 *   Save to Desktop / Downloads / Documents   one click, no dialog; also becomes what ⌘S saves over.
 * Every save leaves a marker in the document's version history ("Saved as draft-3.pdf").
 */

/** Where ⌘S saves the open document (shown in the Save menu). */
let saveTarget: SaveTarget | null = null;
/** A save is running (maybe a dialog is open): more presses meanwhile are ignored rather than queued. */
let saving = false;

async function once(fn: () => Promise<void>) {
  if (saving) return;
  saving = true;
  try {
    await fn();
  } finally {
    saving = false;
  }
}

const openDoc = () => (state.selected?.kind === "doc" ? state.selected.path : null);

/**
 * Whether the open document can be saved now. Only a finished, successful build: otherwise the PDF on
 * screen is an older one than the source, and the history marker would point at the wrong version.
 */
function ready(): boolean {
  if (!openDoc() || !state.lastPdf) toast("Open a document that builds to save its PDF");
  else if (state.build === "running") toast("Still building. Save again when it's done, so the PDF matches your source.");
  else if (state.build === "failed") toast("The latest build failed, so the PDF is older than your source. Fix the errors (Logs, L), then save.");
  else return true;
  return false;
}

/** Load the open document's save target and show it in the Save menu. Called when a document opens. */
export async function loadSaveTarget() {
  const doc = openDoc();
  const target = doc ? ((await (await fetch(url(API.saveTarget, { doc }))).json().catch(() => ({ target: null }))) as SaveTargetResponse).target : null;
  if (doc !== openDoc()) return; // opened something else meanwhile
  saveTarget = target;
  showTarget();
}

export const hasSaveTarget = () => saveTarget !== null;

function showTarget() {
  $("save-again-name").textContent = saveTarget ? `${saveTarget.name} in ${saveTarget.where}` : "";
  $("reveal-saved").textContent = `Show in ${fileManager}`;
  ui.exportButton.dataset.tip = saveTarget ? `Save over ${saveTarget.name} in ${saveTarget.where}` : "Choose where to save the PDF";
}

export const savePdf = () => save("again");
export const saveAs = () => save("ask");
export const saveTo = (folder: "desktop" | "downloads" | "documents") => save(folder);

function save(to: SaveDestination) {
  return once(async () => {
    if (!ready()) return;
    const doc = openDoc()!;
    const body: SavePdfRequest = { doc, to };
    const res = (await fetch(API.savePdf, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then((r) => r.json())
      .catch(() => ({ error: "Couldn't reach underleaf to save." }))) as SavePdfResponse;
    if ("cancelled" in res) return;
    if ("error" in res) return toast(res.error);
    if (doc === openDoc()) {
      saveTarget = { name: res.name, where: res.where };
      showTarget();
    }
    toast(`Saved ${res.name} to ${res.where}`);
    replay(ui.exportButton, "saved"); // every save shows, even one that adds no version (nothing changed)
  });
}

/** Show the PDF saved last for the open document in Finder / Explorer. */
export async function revealSaved() {
  const doc = openDoc();
  if (!doc) return;
  const body: SaveRevealRequest = { doc };
  const res = await fetch(API.saveReveal, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res?.ok) toast(`That PDF isn't where it was saved anymore. Save it again to show it in ${fileManager}.`);
}
