// Route files and stages: uploading, adding and removing files, stage order
// (automatic, chronological or manual drag-and-drop), totals, and the quick
// route sketch shown while the first preview renders.

import { api, deleteQuietly } from "./api.js";
import { routeOrderChoice, setRouteOrderChoice, stageColors } from "./settings.js";
import { emit, state } from "./state.js";
import {
  byId,
  el,
  formatBytes,
  formatNumber,
  hideAlert,
  showAlert,
  svgElement,
  svgIcon,
} from "./util.js";

const FALLBACK_EXTENSIONS = [".gpx", ".fit"];
const ICONS = {
  up: "m6 15 6-6 6 6",
  down: "m6 9 6 6 6-6",
  remove: ["m6 6 12 12", "M18 6 6 18"],
};

let uploading = false;

function limits() {
  const configured = state.config?.limits || {};
  return {
    maxFiles: Math.min(Number(configured.max_files || 15), Number(configured.hard_max_files || 15)),
    maxFileBytes: Number(configured.max_file_bytes || 25 * 1024 ** 2),
    maxUploadBytes: Number(configured.max_upload_bytes || 100 * 1024 ** 2),
  };
}

function extensions() {
  const configured = state.config?.route_extensions;
  const valid = Array.isArray(configured)
    ? configured.map((value) => String(value).toLowerCase()).filter((value) => /^\.[a-z0-9]+$/.test(value))
    : [];
  return valid.length ? valid : FALLBACK_EXTENSIONS;
}

const fileKey = (file) => `${file.name}:${file.size}:${file.lastModified}`;

function extensionOf(name) {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

// --- Errors and status ------------------------------------------------------

function uploadAlerts() {
  return state.upload ? [byId("upload-alert")] : [byId("upload-alert"), byId("dropzone-alert")];
}

function showUploadError(error, title) {
  for (const alert of uploadAlerts()) showAlert(alert, error, title);
}

function clearUploadErrors() {
  hideAlert(byId("upload-alert"));
  hideAlert(byId("dropzone-alert"));
}

function setUploadStatus(text) {
  byId("upload-status").textContent = text;
  byId("dropzone-status").textContent = text;
  for (const id of ["add-files", "drop-more", "dropzone-button"]) byId(id).disabled = Boolean(text);
}

// --- Adding, removing, and uploading files ----------------------------------

export function addFiles(fileList) {
  clearUploadErrors();
  const incoming = [...fileList];
  if (!incoming.length) return;
  const allowed = extensions();
  const { maxFiles, maxFileBytes, maxUploadBytes } = limits();
  const invalid = incoming.find((file) => !allowed.includes(extensionOf(file.name)));
  if (invalid) {
    const formats = allowed.map((extension) => extension.slice(1).toUpperCase()).join(" or ");
    showUploadError(new Error(`${invalid.name} is not a ${formats} file.`), "Choose route files");
    return;
  }
  const oversized = incoming.find((file) => file.size > maxFileBytes);
  if (oversized) {
    showUploadError(
      new Error(`${oversized.name} is ${formatBytes(oversized.size)}; the limit is ${formatBytes(maxFileBytes)}.`),
      "File is too large",
    );
    return;
  }
  const files = [...state.files];
  for (const file of incoming) {
    if (!files.some((item) => item.key === fileKey(file))) files.push({ file, key: fileKey(file) });
  }
  if (files.length === state.files.length) return;
  if (files.length > maxFiles) {
    showUploadError(new Error(`Use no more than ${maxFiles} GPX or FIT files in one map.`), "Too many files");
    return;
  }
  const total = files.reduce((sum, item) => sum + item.file.size, 0);
  if (total > maxUploadBytes) {
    showUploadError(
      new Error(`These files total ${formatBytes(total)}; the limit is ${formatBytes(maxUploadBytes)}.`),
      "Upload is too large",
    );
    return;
  }
  uploadFiles(files);
}

function removeFile(sourceIndex) {
  clearUploadErrors();
  const files = state.files.filter((_, index) => index !== sourceIndex);
  if (files.length) {
    uploadFiles(files);
    return;
  }
  if (state.upload) deleteQuietly(`/api/uploads/${encodeURIComponent(state.upload.upload_id)}`);
  state.files = [];
  state.upload = null;
  state.manualOrder = null;
  renderStages();
  emit("routes-changed");
}

/** Stable identity of each route across re-uploads: its file plus its position in that file. */
function routeKeys(upload, files) {
  const seen = new Map();
  return upload.routes.map((route) => {
    const count = seen.get(route.source_index) || 0;
    seen.set(route.source_index, count + 1);
    return `${files[route.source_index]?.key}#${count}`;
  });
}

async function uploadFiles(files) {
  if (uploading) return;
  uploading = true;
  const previous = state.upload;
  const previousManualKeys =
    previous && state.manualOrder
      ? state.manualOrder.map((index) => routeKeys(previous, state.files)[index])
      : null;
  setUploadStatus(files.length === 1 ? "Reading 1 file…" : `Reading ${files.length} files…`);
  const formData = new FormData();
  for (const { file } of files) formData.append("files", file, file.name);
  try {
    const upload = await api("/api/uploads", { method: "POST", body: formData });
    state.files = files;
    state.upload = upload;
    state.manualOrder = null;
    if (previousManualKeys) {
      const keys = routeKeys(upload, files);
      const kept = previousManualKeys.map((key) => keys.indexOf(key)).filter((index) => index >= 0);
      const added = keys.map((_, index) => index).filter((index) => !kept.includes(index));
      state.manualOrder = [...kept, ...added];
    }
    if (previous && previous.upload_id !== upload.upload_id) {
      deleteQuietly(`/api/uploads/${encodeURIComponent(previous.upload_id)}`);
    }
    renderStages();
    emit("routes-changed");
  } catch (error) {
    showUploadError(error, "The files could not be read");
  } finally {
    uploading = false;
    setUploadStatus("");
  }
}

// --- Stage order ---------------------------------------------------------------

/** Nearest-endpoint itinerary, mirroring the server's `order_routes`. */
function automaticOrder(routes) {
  const endpoints = routes.map((route) => [route.outline[0], route.outline[route.outline.length - 1]]);
  const distance = (first, second) => {
    const meanLatitude = (((first[0] + second[0]) / 2) * Math.PI) / 180;
    return Math.hypot(first[0] - second[0], (first[1] - second[1]) * Math.cos(meanLatitude));
  };
  const unused = routes.map((_, index) => index).filter((index) => endpoints[index][0]);
  if (unused.length < 2) return unused;
  let northern = unused[0];
  for (const index of unused) {
    const top = Math.max(endpoints[index][0][0], endpoints[index][1][0]);
    if (top > Math.max(endpoints[northern][0][0], endpoints[northern][1][0])) northern = index;
  }
  const order = [northern];
  unused.splice(unused.indexOf(northern), 1);
  let [start, end] = endpoints[northern];
  let current = end[0] > start[0] ? start : end;
  while (unused.length) {
    let best = null;
    for (const index of unused) {
      for (const [side, point] of endpoints[index].entries()) {
        const candidate = distance(current, point);
        if (!best || candidate < best.distance) best = { index, side, distance: candidate };
      }
    }
    order.push(best.index);
    unused.splice(unused.indexOf(best.index), 1);
    [start, end] = endpoints[best.index];
    current = best.side === 1 ? start : end;
  }
  return order;
}

/** Route indices in the order the poster will list them. */
export function displayOrder() {
  const routes = state.upload?.routes || [];
  const choice = routeOrderChoice();
  if (choice === "manual" && state.manualOrder?.length === routes.length) return state.manualOrder;
  if (choice === "auto") return automaticOrder(routes);
  return routes.map((_, index) => index);
}

/** The manual stage order to send with a poster render, or null. */
export function routeSequence() {
  return routeOrderChoice() === "manual" && state.upload ? [...displayOrder()] : null;
}

function setManualOrder(order) {
  state.manualOrder = order;
  if (routeOrderChoice() !== "manual") setRouteOrderChoice("manual");
  renderStages();
  emit("order-changed");
  emit("settings-changed", { product: "poster", exportOnly: false });
}

function moveStage(position, offset) {
  const order = [...displayOrder()];
  const target = position + offset;
  if (target < 0 || target >= order.length) return;
  [order[position], order[target]] = [order[target], order[position]];
  setManualOrder(order);
  byId("stage-list").children[target]?.querySelector(offset < 0 ? "[data-move=up]" : "[data-move=down]")?.focus();
}

export function onOrderChoiceChanged() {
  if (routeOrderChoice() === "manual" && state.upload && state.manualOrder?.length !== state.upload.routes.length) {
    state.manualOrder = automaticOrder(state.upload.routes);
  }
  renderStages();
}

// --- Rendering ------------------------------------------------------------------

function stageItem(route, routeIndex, position, count, color) {
  const file = state.upload.files[route.source_index];
  const started = route.started_at ? new Date(route.started_at) : null;
  const date = started && !Number.isNaN(started.valueOf()) ? `${started.toLocaleDateString()} · ` : "";
  const meta = `${date}${formatNumber(route.distance_km)} km · +${formatNumber(route.ascent_m, 0)} m`;
  const name = route.name || "Unnamed stage";
  const removeLabel =
    file?.route_count > 1
      ? `Remove ${file.display_name} (${file.route_count} stages)`
      : `Remove stage ${name}`;
  const handle = svgElement("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", class: "stage-item__handle" });
  for (const [cx, cy] of [[9, 6], [15, 6], [9, 12], [15, 12], [9, 18], [15, 18]]) {
    handle.append(svgElement("circle", { cx, cy, r: 1.6 }));
  }
  const item = el(
    "li",
    { className: "stage-item", draggable: "true", "data-position": position },
    handle,
    el("span", { className: "stage-item__dot", style: { background: color }, "aria-hidden": "true" }),
    el(
      "span",
      { className: "stage-item__text" },
      el("strong", { className: "stage-item__name", text: name }),
      el("span", { className: "stage-item__meta", text: meta }),
      el("span", {
        className: "stage-item__file",
        text: file?.display_name || "",
        title: file?.display_name || "",
      }),
    ),
    el(
      "span",
      { className: "stage-item__actions" },
      el(
        "button",
        {
          type: "button",
          "data-move": "up",
          "aria-label": `Move ${name} earlier`,
          disabled: position === 0,
          onClick: () => moveStage(position, -1),
        },
        svgIcon(ICONS.up),
      ),
      el(
        "button",
        {
          type: "button",
          "data-move": "down",
          "aria-label": `Move ${name} later`,
          disabled: position === count - 1,
          onClick: () => moveStage(position, 1),
        },
        svgIcon(ICONS.down),
      ),
      el(
        "button",
        { type: "button", "aria-label": removeLabel, onClick: () => removeFile(route.source_index) },
        svgIcon(ICONS.remove),
      ),
    ),
  );
  item.dataset.routeIndex = routeIndex;
  return item;
}

export function renderStages() {
  const upload = state.upload;
  const hasRoutes = Boolean(upload?.routes?.length);
  document.body.dataset.hasRoutes = String(hasRoutes);
  byId("dropzone").hidden = hasRoutes;
  byId("preview").hidden = !hasRoutes;
  byId("stages-empty").hidden = hasRoutes;
  byId("drop-more").hidden = !hasRoutes;
  byId("route-totals").hidden = !hasRoutes;
  byId("export-button").disabled = !hasRoutes;
  const list = byId("stage-list");
  if (!hasRoutes) {
    list.replaceChildren();
    byId("expiry-note").textContent = "";
    return;
  }
  const order = displayOrder();
  const colors = stageColors(order.length);
  list.replaceChildren(
    ...order.map((routeIndex, position) =>
      stageItem(upload.routes[routeIndex], routeIndex, position, order.length, colors[position]),
    ),
  );
  byId("total-stages").textContent = formatNumber(upload.summary.route_count, 0);
  byId("total-distance").textContent = formatNumber(upload.summary.distance_km, 0);
  byId("total-ascent").textContent = formatNumber(upload.summary.ascent_m, 0);
  const expiry = upload.expires_at ? new Date(upload.expires_at) : null;
  byId("expiry-note").textContent =
    expiry && !Number.isNaN(expiry.valueOf())
      ? `Uploaded files are deleted after ${expiry.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
      : "Uploaded files are deleted automatically.";
}

/** Draw the routes into an SVG with the frame's aspect ratio. */
export function drawRouteSketch(svg, aspect) {
  const routes = state.upload?.routes || [];
  const order = displayOrder();
  const height = 1000;
  const width = Math.round(height * aspect);
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.replaceChildren();
  const points = order.flatMap((index) => routes[index].outline);
  if (points.length < 2) return;
  const meanLatitude = points.reduce((sum, [lat]) => sum + lat, 0) / points.length;
  const scaleX = Math.cos((meanLatitude * Math.PI) / 180);
  const xs = points.map(([, lon]) => lon * scaleX);
  const ys = points.map(([lat]) => -lat);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const span = Math.max((maxX - minX) / width, (maxY - minY) / height, 1e-9);
  const scale = 0.76 / span;
  const offsetX = (width - (maxX - minX) * scale) / 2;
  const offsetY = (height - (maxY - minY) * scale) / 2;
  const project = ([lat, lon]) => [
    offsetX + (lon * scaleX - minX) * scale,
    offsetY + (-lat - minY) * scale,
  ];
  const colors = stageColors(order.length);
  order.forEach((routeIndex, position) => {
    const projected = routes[routeIndex].outline.map(project);
    const d = projected.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
    svg.append(svgElement("path", { d, stroke: colors[position] }));
  });
}

// --- Drag and drop ----------------------------------------------------------------

function bindStageDragging() {
  const list = byId("stage-list");
  let dragged = null;
  const clearMarkers = () => {
    for (const item of list.children) item.classList.remove("is-drop-before", "is-drop-after");
  };
  list.addEventListener("dragstart", (event) => {
    const item = event.target.closest(".stage-item");
    if (!item) return;
    dragged = Number(item.dataset.position);
    item.classList.add("is-dragging");
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/x-outdoor-stage", String(dragged));
  });
  list.addEventListener("dragover", (event) => {
    if (dragged === null) return;
    event.preventDefault();
    const item = event.target.closest(".stage-item");
    clearMarkers();
    if (!item) return;
    const rect = item.getBoundingClientRect();
    item.classList.add(event.clientY < rect.top + rect.height / 2 ? "is-drop-before" : "is-drop-after");
  });
  list.addEventListener("drop", (event) => {
    if (dragged === null) return;
    event.preventDefault();
    const item = event.target.closest(".stage-item");
    const order = [...displayOrder()];
    if (item) {
      let target = Number(item.dataset.position);
      if (item.classList.contains("is-drop-after")) target += 1;
      const [moved] = order.splice(dragged, 1);
      order.splice(target > dragged ? target - 1 : target, 0, moved);
      setManualOrder(order);
    }
    clearMarkers();
  });
  list.addEventListener("dragend", () => {
    dragged = null;
    clearMarkers();
    for (const item of list.children) item.classList.remove("is-dragging");
  });
}

function bindWindowDrop() {
  const overlay = byId("drop-overlay");
  let depth = 0;
  const carriesFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth += 1;
    overlay.hidden = false;
  });
  window.addEventListener("dragover", (event) => {
    if (carriesFiles(event)) event.preventDefault();
  });
  window.addEventListener("dragleave", (event) => {
    if (!carriesFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  window.addEventListener("drop", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    overlay.hidden = true;
    addFiles(event.dataTransfer.files);
  });
}

export function initStages() {
  const input = byId("file-input");
  input.accept = [...extensions(), "application/gpx+xml", "application/vnd.ant.fit"].join(",");
  const browse = () => input.click();
  for (const id of ["add-files", "drop-more", "dropzone-button"]) byId(id).addEventListener("click", browse);
  input.addEventListener("change", () => {
    addFiles(input.files);
    input.value = "";
  });
  const { maxFiles, maxFileBytes } = limits();
  for (const node of document.querySelectorAll('[data-limit="max-files"]')) node.textContent = maxFiles;
  for (const node of document.querySelectorAll('[data-limit="max-file-size"]')) {
    node.textContent = formatBytes(maxFileBytes);
  }
  bindStageDragging();
  bindWindowDrop();
  renderStages();
}
