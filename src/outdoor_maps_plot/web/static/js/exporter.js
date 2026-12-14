// Export popover: final renders with progress, cancel, download, and delete.

import { deleteQuietly, startRender, trackJob } from "./api.js";
import { collectConfig, exportSummary, validate, validationError } from "./settings.js";
import { routeSequence } from "./stages.js";
import { emit, state } from "./state.js";
import { byId, el, formatBytes, hideAlert, showAlert } from "./util.js";

const PRODUCT_NAMES = { poster: "poster", relief: "3D relief" };

const exporter = {
  job: null,
  tracker: null,
  /** Finished export per product: the job status including its artifact. */
  results: { poster: null, relief: null },
};

const panel = byId("export-panel");
const toggle = byId("export-button");

function isOpen() {
  return !panel.hidden;
}

function setOpen(open) {
  panel.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
  if (open) {
    refreshExport();
    const focusTarget = exporter.results[state.product] && !exporter.job ? byId("export-download") : byId("export-start");
    (focusTarget.hidden ? byId("export-close") : focusTarget).focus();
  }
}

function formatLabel(product) {
  if (product === "relief") return "3MF";
  return collectConfig("poster").output_format.toUpperCase();
}

/** Re-read settings into the panel: title, summary, and button labels. */
export function refreshExport() {
  const product = state.product;
  byId("export-title").textContent = `Export ${PRODUCT_NAMES[product]}`;
  for (const element of panel.querySelectorAll("[data-products]")) {
    element.hidden = !element.dataset.products.split(" ").includes(product);
  }
  byId("export-summary").replaceChildren(
    ...exportSummary(product).flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]),
  );
  const result = exporter.results[product];
  const running = Boolean(exporter.job);
  byId("export-start").hidden = running;
  byId("export-start").textContent = result ? `Generate a new ${formatLabel(product)}` : `Generate ${formatLabel(product)}`;
  byId("export-progress").hidden = !running;
  byId("export-result").hidden = running || !result;
  if (result) showResult(result);
}

function showResult(status) {
  const artifact = status.artifact;
  byId("export-filename").textContent = artifact.filename;
  byId("export-size").textContent = `· ${formatBytes(artifact.size_bytes)}`;
  byId("export-download").href = artifact.download_url;
  byId("export-download").textContent =
    status.product_kind === "relief" ? "Download 3MF" : `Download ${artifact.filename.split(".").pop().toUpperCase()}`;
  const message = status.progress?.message || "";
  const warning = message.includes("—") ? message.split("—").slice(1).join("—").trim() : "";
  byId("export-warning").hidden = !warning;
  byId("export-warning").textContent = warning;
}

function setProgress(update) {
  const percent = Math.max(0, Math.min(100, Number(update.progress?.percent) || 0));
  byId("export-phase").textContent = update.progress?.message || "Working…";
  byId("export-percent").textContent = `${percent}%`;
  byId("export-bar").style.width = `${percent}%`;
  panel.querySelector('[role="progressbar"]').setAttribute("aria-valuenow", percent);
  if (percent % 20 === 0) byId("export-live").textContent = `${update.progress?.message || ""}, ${percent} percent`;
  byId("export-button-label").textContent = `Exporting ${percent}%`;
}

function finishRun() {
  exporter.job = null;
  exporter.tracker = null;
  byId("export-button-label").textContent = "Export";
}

async function start() {
  const product = state.product;
  hideAlert(byId("export-alert"));
  const problems = validate(product);
  if (problems.length) {
    showAlert(byId("export-alert"), validationError(problems));
    emit("reveal-field", { element: problems[0].element });
    return;
  }
  setProgress({ progress: { percent: 0, message: "Waiting for a render worker" } });
  const pending = { pending: true, product };
  let accepted;
  try {
    exporter.job = pending;
    refreshExport();
    accepted = await startRender({
      upload_id: state.upload.upload_id,
      mode: "final",
      product_kind: product,
      config: collectConfig(product),
      route_sequence: product === "poster" ? routeSequence() : null,
    });
  } catch (error) {
    if (exporter.job !== pending) return;
    finishRun();
    refreshExport();
    showAlert(byId("export-alert"), error, `The ${PRODUCT_NAMES[product]} could not start`);
    return;
  }
  if (exporter.job !== pending) {
    // Cancelled while the request was in flight.
    deleteQuietly(`/api/renders/${encodeURIComponent(accepted.job_id)}`);
    return;
  }
  const job = { ...accepted, product };
  exporter.job = job;
  const tracker = trackJob(accepted, (update) => {
    if (exporter.job === job) setProgress(update);
  });
  exporter.tracker = tracker;
  let status;
  try {
    status = await tracker.promise;
  } catch (error) {
    if (exporter.job !== job) return;
    finishRun();
    refreshExport();
    if (error.code !== "stopped") showAlert(byId("export-alert"), error, "Export status was lost");
    return;
  }
  if (exporter.job !== job) return;
  finishRun();
  if (status.status === "succeeded" && status.artifact) {
    const previous = exporter.results[product];
    if (previous) deleteQuietly(`/api/renders/${encodeURIComponent(previous.job_id)}`);
    exporter.results[product] = status;
    refreshExport();
    if (!isOpen()) setOpen(true);
    byId("export-result").focus();
    return;
  }
  refreshExport();
  if (status.status === "cancelled") return;
  showAlert(
    byId("export-alert"),
    status.error || new Error("The render failed."),
    `The ${PRODUCT_NAMES[product]} could not be generated`,
  );
}

function cancel() {
  const job = exporter.job;
  if (!job) return;
  exporter.tracker?.stop();
  if (job.job_id) deleteQuietly(`/api/renders/${encodeURIComponent(job.job_id)}`);
  finishRun();
  refreshExport();
  byId("export-start").focus();
}

function deleteResult() {
  const result = exporter.results[state.product];
  if (!result) return;
  deleteQuietly(`/api/renders/${encodeURIComponent(result.job_id)}`);
  exporter.results[state.product] = null;
  refreshExport();
  byId("export-start").focus();
}

/** Drop finished exports, for example after the routes changed. */
export function resetExports() {
  if (exporter.job) cancel();
  for (const product of Object.keys(exporter.results)) {
    const result = exporter.results[product];
    if (result) deleteQuietly(`/api/renders/${encodeURIComponent(result.job_id)}`);
    exporter.results[product] = null;
  }
  hideAlert(byId("export-alert"));
  refreshExport();
}

export function initExporter() {
  toggle.addEventListener("click", () => setOpen(!isOpen()));
  byId("export-close").addEventListener("click", () => {
    setOpen(false);
    toggle.focus();
  });
  byId("export-start").addEventListener("click", start);
  byId("export-cancel").addEventListener("click", cancel);
  byId("export-delete").addEventListener("click", deleteResult);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      setOpen(false);
      toggle.focus();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (isOpen() && !panel.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
  });
  refreshExport();
}
