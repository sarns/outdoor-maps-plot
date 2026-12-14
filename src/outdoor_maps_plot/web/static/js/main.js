// Entry point: loads the server configuration, then wires tabs, the product
// switch, and the settings, stages, preview, and export modules together.

import { api } from "./api.js";
import { initExporter, refreshExport, resetExports } from "./exporter.js";
import {
  initPreview,
  onProductChanged,
  refreshFrame,
  resetPreviews,
  schedulePreview,
} from "./preview.js";
import { initSettings, persist, rememberTab, resetSettings, restoredInterface } from "./settings.js";
import { initStages, onOrderChoiceChanged, renderStages } from "./stages.js";
import { on, state } from "./state.js";
import { byId } from "./util.js";

const activeTab = { poster: "route", relief: "route" };
const tabs = () => [...document.querySelectorAll('[role="tab"]')];
const visibleTabs = () => tabs().filter((tab) => !tab.hidden);

function activateTab(name, { focus = false } = {}) {
  for (const tab of tabs()) {
    const selected = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) tab.focus();
  }
  for (const panel of document.querySelectorAll("[data-tab-panel]")) {
    panel.hidden = panel.dataset.tabPanel !== name;
  }
  activeTab[state.product] = name;
  rememberTab(state.product, name);
}

function bindTabs() {
  for (const tab of tabs()) tab.addEventListener("click", () => activateTab(tab.dataset.tab));
  document.querySelector('[role="tablist"]').addEventListener("keydown", (event) => {
    const visible = visibleTabs();
    const current = visible.indexOf(document.activeElement);
    if (current < 0) return;
    const next = {
      ArrowRight: (current + 1) % visible.length,
      ArrowLeft: (current - 1 + visible.length) % visible.length,
      Home: 0,
      End: visible.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    activateTab(visible[next].dataset.tab, { focus: true });
  });
}

function applyProduct(product, { initial = false } = {}) {
  state.product = product;
  document.body.dataset.product = product;
  for (const radio of document.querySelectorAll('input[name="product_kind"]')) {
    radio.checked = radio.value === product;
  }
  for (const element of document.querySelectorAll("[data-products]")) {
    element.hidden = !element.dataset.products.split(" ").includes(product);
  }
  const wanted = activeTab[product];
  activateTab(visibleTabs().some((tab) => tab.dataset.tab === wanted) ? wanted : "route");
  renderStages();
  refreshExport();
  if (!initial) {
    persist();
    onProductChanged();
  }
}

function revealField(element) {
  const panel = element.closest("[data-tab-panel]");
  if (panel) activateTab(panel.dataset.tabPanel);
  const details = element.closest("details");
  if (details) details.open = true;
  element.focus();
}

function bindEvents() {
  for (const radio of document.querySelectorAll('input[name="product_kind"]')) {
    radio.addEventListener("change", () => {
      if (radio.checked) applyProduct(radio.value);
    });
  }
  byId("reset-settings").addEventListener("click", resetSettings);

  on("settings-changed", ({ product, exportOnly }) => {
    if (product !== state.product) return;
    renderStages();
    refreshFrame();
    refreshExport();
    if (!exportOnly) schedulePreview();
  });
  on("order-changed", onOrderChoiceChanged);
  on("routes-changed", () => {
    resetPreviews();
    resetExports();
    refreshFrame();
    if (state.upload) schedulePreview();
  });
  on("reveal-field", ({ element }) => revealField(element));
}

function showStartupError(error) {
  byId("app-alert-message").textContent = error?.message || String(error);
  byId("app-alert").hidden = false;
  byId("app-alert-retry").addEventListener("click", () => window.location.reload());
  for (const id of ["dropzone-button", "add-files"]) byId(id).disabled = true;
}

async function boot() {
  try {
    state.config = await api("/api/config");
  } catch (error) {
    byId("app-alert-title").textContent = "The map service could not be reached.";
    showStartupError(error);
    return;
  }
  initSettings(state.config);
  initStages();
  initPreview();
  initExporter();
  bindTabs();
  bindEvents();
  const restored = restoredInterface();
  Object.assign(activeTab, restored.tabs || {});
  applyProduct(restored.product === "relief" ? "relief" : "poster", { initial: true });
  refreshFrame();
}

boot();
