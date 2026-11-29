import { API } from "../../shared/protocol";
import type { LatexStatus } from "../../shared/types";
import { $ } from "../core/util";

/**
 * The bar under the title bar while LaTeX gets ready: the first time underleaf runs without a TeX
 * installation, Tectonic downloads what documents need (builds wait for it, so their "Building" would
 * otherwise sit there unexplained), and later when a build needs a file it hasn't downloaded before.
 * If the download fails (offline), it says so and offers to try again.
 */
export function showLatexStatus(status: LatexStatus) {
  const bar = $("latex-bar");
  const what = bar.querySelector<HTMLElement>(".latex-what")!;
  const detail = bar.querySelector<HTMLElement>(".latex-detail")!;
  const retry = $("latex-retry") as HTMLButtonElement;
  bar.hidden = status.state === "ready";
  bar.dataset.state = status.state;
  retry.hidden = status.state !== "failed";
  retry.disabled = false;
  if (status.state === "setting-up") {
    what.textContent = "Setting up LaTeX (first time only)";
    detail.textContent = status.files ? `${status.files} files downloaded · ${status.latest ?? ""}` : "Starting the download…";
  } else if (status.state === "fetching") {
    what.textContent = "Downloading what this document needs";
    detail.textContent = `${status.files} file${status.files === 1 ? "" : "s"} · ${status.latest ?? ""}`;
  } else if (status.state === "failed") {
    what.textContent = "LaTeX isn't set up yet.";
    detail.textContent = status.message;
  }
  retry.onclick = () => {
    retry.disabled = true;
    void fetch(API.latexRetry, { method: "POST" });
  };
}
