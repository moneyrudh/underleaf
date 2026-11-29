import path from "node:path";

/**
 * The system's own folder dialog, shown by the server (a web page can't learn a folder's real path).
 * Returns the chosen folder, null when cancelled, or "unsupported" where no dialog is available.
 */
export async function pickFolder(): Promise<string | null | "unsupported"> {
  const prompt = "Open a folder in underleaf";
  let cmd: string[] | null = null;
  if (process.platform === "darwin") {
    cmd = ["osascript", "-e", "activate", "-e", `POSIX path of (choose folder with prompt "${prompt}")`];
  } else if (process.platform === "win32") {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = "${prompt}"; if ($d.ShowDialog() -eq "OK") { $d.SelectedPath }`;
    cmd = ["powershell", "-NoProfile", "-Command", ps];
  } else if (Bun.which("zenity")) {
    cmd = ["zenity", "--file-selection", "--directory", `--title=${prompt}`];
  } else if (Bun.which("kdialog")) {
    cmd = ["kdialog", "--getexistingdirectory", ".", "--title", prompt];
  }
  if (!cmd) return "unsupported";
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const out = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  return out ? out.replace(/\/$/, "") || "/" : null; // cancelling prints nothing
}

/**
 * The system's save dialog, shown by the server like pickFolder, starting in `folder` with `name` filled
 * in. Returns the chosen file (ending in .pdf), null when cancelled, or "unsupported". The dialog asks
 * before replacing a file. UNDERLEAF_SAVE_DIALOG stands in for it (the smoke test): a program given the
 * name and folder that prints the chosen path.
 */
export async function pickSaveFile(name: string, folder: string): Promise<string | null | "unsupported"> {
  const prompt = "Save the PDF";
  let cmd: string[] | null = null;
  // The name and folder go in as arguments or environment, never into the script text.
  const env = { ...process.env, UL_NAME: name, UL_FOLDER: folder };
  if (process.env.UNDERLEAF_SAVE_DIALOG) {
    cmd = [process.env.UNDERLEAF_SAVE_DIALOG, name, folder];
  } else if (process.platform === "darwin") {
    const script = `on run argv
  activate
  POSIX path of (choose file name with prompt "${prompt}" default name (item 1 of argv) default location (POSIX file (item 2 of argv)))
end run`;
    cmd = ["osascript", "-e", script, name, folder];
  } else if (process.platform === "win32") {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.Title = "${prompt}"; $d.FileName = $env:UL_NAME; $d.InitialDirectory = $env:UL_FOLDER; $d.Filter = "PDF|*.pdf"; if ($d.ShowDialog() -eq "OK") { $d.FileName }`;
    cmd = ["powershell", "-NoProfile", "-Command", ps];
  } else if (Bun.which("zenity")) {
    cmd = ["zenity", "--file-selection", "--save", "--confirm-overwrite", `--title=${prompt}`, `--filename=${path.join(folder, name)}`];
  } else if (Bun.which("kdialog")) {
    cmd = ["kdialog", "--getsavefilename", path.join(folder, name), "*.pdf", "--title", prompt];
  }
  if (!cmd) return "unsupported";
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", env });
  const out = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  if (!out) return null;
  return /\.pdf$/i.test(out) ? out : out + ".pdf";
}
