// Live preview: renders automatically after uploads and setting changes.
//
// Only one preview job runs at a time. A newer request supersedes a running one
// (which is cancelled on the server), so the image always converges on the
// latest settings, and a failed render keeps the last good image on screen.

import { deleteQuietly, startRender, trackJob } from "./api.js";
import { collectConfig, frameAspect, statusSummary, validate } from "./settings.js";
import { drawRouteSketch, routeSequence } from "./stages.js";
import { state } from "./state.js";
import { byId, debounce, hideAlert, showAlert, titleCase } from "./util.js";

const DELAY_MS = 700;

const preview = {
  job: null,
  tracker: null,
  /** Per product: { key, url, jobId } of the image on screen. */
  shown: { poster: null, relief: null },
};

function requestKey(product) {
  return JSON.stringify({
    upload: state.upload?.upload_id,
    product,
    config: collectConfig(product),
    sequence: product === "poster" ? routeSequence() : null,
  });
}

function setStatus(kind, text) {
  byId("status-dot").dataset.state = kind;
  byId("status-text").textContent = text;
  byId("status-summary").textContent = statusSummary();
}

function setBadge(text) {
  byId("preview-badge").hidden = !text;
  if (text) byId("preview-badge-text").textContent = text;
}

/** Update frame proportions and the placeholder sketch without rendering. */
export function refreshFrame() {
  const frame = byId("preview-frame");
  const aspect = frameAspect();
  frame.style.setProperty("--frame-aspect", aspect.toFixed(4));
  const shown = preview.shown[state.product];
  const image = byId("preview-image");
  if (shown) {
    if (image.getAttribute("src") !== shown.url) image.src = shown.url;
    image.hidden = false;
    image.alt = state.product === "relief" ? "Top view of the 3D relief" : "Poster preview";
    byId("route-sketch").hidden = true;
  } else {
    image.hidden = true;
    byId("route-sketch").hidden = false;
    drawRouteSketch(byId("route-sketch"), aspect);
  }
  byId("status-summary").textContent = statusSummary();
}

function stopCurrent() {
  preview.tracker?.stop();
  preview.tracker = null;
  if (preview.job) deleteQuietly(`/api/renders/${encodeURIComponent(preview.job.job_id)}`);
  preview.job = null;
}

async function run() {
  const product = state.product;
  if (!state.upload) return;
  const key = requestKey(product);
  if (preview.shown[product]?.key === key) {
    stopCurrent();
    setBadge("");
    setStatus("ok", "Preview up to date");
    return;
  }
  if (preview.job?.key === key) return;
  const problems = validate(product);
  if (problems.length) {
    stopCurrent();
    setBadge("");
    const error = new Error("The preview is paused until these settings are fixed:");
    error.details = problems.map((problem) => problem.message);
    showAlert(byId("preview-alert"), error);
    setStatus("error", "Preview paused");
    return;
  }
  hideAlert(byId("preview-alert"));
  stopCurrent();
  const label = product === "relief" ? "Rendering relief preview…" : "Rendering preview…";
  setBadge(label);
  setStatus("busy", label);
  let accepted;
  try {
    accepted = await startRender({
      upload_id: state.upload.upload_id,
      mode: "preview",
      product_kind: product,
      config: collectConfig(product),
      route_sequence: product === "poster" ? routeSequence() : null,
    });
  } catch (error) {
    handleFailure(error, product);
    return;
  }
  const job = { ...accepted, key, product };
  preview.job = job;
  const tracker = trackJob(accepted, (update) => {
    if (preview.job !== job) return;
    const percent = Number(update.progress?.percent) || 0;
    const phase = titleCase(String(update.progress?.phase || "rendering").replaceAll("_", " "));
    setBadge(`${phase} · ${percent}%`);
  });
  preview.tracker = tracker;
  let status;
  try {
    status = await tracker.promise;
  } catch (error) {
    if (error.code !== "stopped" && preview.job === job) handleFailure(error, product);
    return;
  }
  if (preview.job !== job) return;
  preview.job = null;
  preview.tracker = null;
  if (status.status !== "succeeded" || !status.artifact) {
    if (status.status !== "cancelled") {
      handleFailure(status.error || new Error("The preview could not be rendered."), product);
    }
    return;
  }
  await showImage(status, job);
  if (state.product === product && requestKey(product) !== key) schedulePreview(0);
}

async function showImage(status, job) {
  const url = `${status.artifact.download_url}?t=${Date.now()}`;
  const loader = new Image();
  loader.src = url;
  try {
    await loader.decode();
  } catch {
    handleFailure(new Error("The preview image could not be loaded."), job.product);
    return;
  }
  const previous = preview.shown[job.product];
  preview.shown[job.product] = { key: job.key, url, jobId: status.job_id };
  if (previous?.jobId) deleteQuietly(`/api/renders/${encodeURIComponent(previous.jobId)}`);
  if (state.product !== job.product) return;
  refreshFrame();
  setBadge("");
  const warning = status.progress?.message?.includes("—") ? status.progress.message.split("—")[1].trim() : "";
  setStatus("ok", warning ? `Preview up to date · ${warning}` : "Preview up to date");
}

function handleFailure(error, product) {
  if (state.product !== product) return;
  setBadge("");
  showAlert(byId("preview-alert"), error, "The preview could not be rendered");
  setStatus("error", "Preview failed");
}

export const schedulePreview = debounce(() => run(), DELAY_MS);

/** Forget every preview, for example after the routes changed. */
export function resetPreviews() {
  stopCurrent();
  for (const product of Object.keys(preview.shown)) {
    const shown = preview.shown[product];
    if (shown?.jobId) deleteQuietly(`/api/renders/${encodeURIComponent(shown.jobId)}`);
    preview.shown[product] = null;
  }
  hideAlert(byId("preview-alert"));
  setBadge("");
}

/** Called when the active product changes: show its last image, then refresh. */
export function onProductChanged() {
  stopCurrent();
  hideAlert(byId("preview-alert"));
  setBadge("");
  refreshFrame();
  if (state.upload) {
    setStatus("ok", "Preview up to date");
    schedulePreview();
  }
}

export function initPreview() {
  byId("preview-image").addEventListener("error", () => {
    byId("preview-image").hidden = true;
    byId("route-sketch").hidden = false;
  });
}
