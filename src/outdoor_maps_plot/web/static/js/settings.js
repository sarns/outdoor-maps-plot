// Poster and relief settings: form <-> API config mapping, presets, persistence,
// and validation. Every control that maps 1:1 to an API field carries that
// field's name; controls named `ui_*` are interface state that is translated
// into API fields in `collectConfig`.

import { emit, state } from "./state.js";
import { byId, debounce, el, radioValue, setRadio, titleCase } from "./util.js";

const STORAGE_KEY = "outdoor-maps-settings";
const STORAGE_VERSION = 1;
const MAIN_PAPER_SIZES = ["A4", "A3", "A2", "LETTER"];
const EXPORT_ONLY_FIELDS = new Set(["output_format", "dpi", "jpeg_quality"]);
const PROVIDER_LABELS = {
  opentopo: "OpenTopoMap",
  esri: "Esri",
  stadia: "Stadia Maps",
  thunderforest: "Thunderforest",
};
const PAPER_RATIOS = {
  A0: 841 / 1189,
  A1: 594 / 841,
  A2: 420 / 594,
  A3: 297 / 420,
  A4: 210 / 297,
  A5: 148 / 210,
  LETTER: 8.5 / 11,
  LEGAL: 8.5 / 14,
  TABLOID: 11 / 17,
};
const ROUTE_ORDER_HELP = {
  auto: "Joins stages at their nearest endpoints.",
  date: "Uses each track’s recorded start time.",
  manual: "Drag stages, or use the arrows, to set the order.",
};
const TRACK_COLOR_HELP = {
  style: "From the selected style",
  custom: "",
  palette: "One color per stage, matched to the style",
};

export const posterForm = byId("poster-form");
export const reliefForm = byId("relief-form");

const defaults = { poster: {}, relief: {} };
const numericFields = { poster: new Set(), relief: new Set() };
let detailPresets = [];
let reliefPresets = [];
let savedInterface = {};

export function formFor(product) {
  return product === "relief" ? reliefForm : posterForm;
}

export function routeOrderChoice() {
  return radioValue(posterForm, "ui_route_order") || "auto";
}

export function setRouteOrderChoice(choice) {
  setRadio(posterForm, "ui_route_order", choice);
  syncSettingsUI();
  persist();
}

/** Interface state restored from the previous visit: product and open tabs. */
export function restoredInterface() {
  return savedInterface;
}

export function selectedStyle() {
  const id = radioValue(posterForm, "style_name") || defaults.poster.style_name;
  return (state.config?.styles || []).find((style) => style.id === id) || state.config?.styles?.[0];
}

// --- Setup ---------------------------------------------------------------

export function initSettings(config) {
  defaults.poster = { ...config.defaults };
  defaults.relief = { ...config.relief_defaults };
  numericFields.poster = numericFieldNames(config.poster_schema);
  numericFields.relief = numericFieldNames(config.relief_schema);
  detailPresets = config.detail_presets || [];
  reliefPresets = config.relief_presets || [];

  buildPaperSizes(config.paper_sizes || Object.keys(PAPER_RATIOS));
  buildProviders(config.providers || []);
  buildStyleGrid(config.styles || [], config.providers || []);
  buildDetailPresets();
  buildReliefPresets();
  applySchemaBounds(posterForm, config.poster_schema);
  applySchemaBounds(reliefForm, config.relief_schema);
  const maxTiles = config.limits?.max_tiles;
  if (maxTiles) byId("max-tiles").max = maxTiles;

  const saved = loadSaved();
  applyPoster({ ...defaults.poster, ...known(saved.poster, defaults.poster) });
  applyRelief({ ...defaults.relief, ...known(saved.relief, defaults.relief) });
  if (["auto", "date", "manual"].includes(saved.routeOrder)) {
    setRadio(posterForm, "ui_route_order", saved.routeOrder);
  }
  repairInvalid(posterForm, defaults.poster);
  repairInvalid(reliefForm, defaults.relief);
  if (!radioValue(posterForm, "style_name")) setRadio(posterForm, "style_name", "classic");
  savedInterface = { product: saved.product, tabs: saved.tabs || {} };

  document.addEventListener("input", onFieldChange);
  document.addEventListener("change", onFieldChange);
  syncSettingsUI();
}

function numericFieldNames(schema) {
  const names = new Set();
  for (const [name, property] of Object.entries(schema?.properties || {})) {
    const types = [property.type, ...(property.anyOf || []).map((option) => option.type)];
    if (types.includes("number") || types.includes("integer")) names.add(name);
  }
  return names;
}

function applySchemaBounds(form, schema) {
  for (const [name, property] of Object.entries(schema?.properties || {})) {
    const input = form.elements.namedItem(name);
    if (!(input instanceof HTMLInputElement)) continue;
    if (input.type === "number" || input.type === "range") {
      if (property.minimum !== undefined) input.min = property.minimum;
      if (property.maximum !== undefined) input.max = property.maximum;
    }
    if (property.maxLength !== undefined) input.maxLength = property.maxLength;
    if (property.minLength !== undefined) input.minLength = property.minLength;
  }
}

function buildPaperSizes(sizes) {
  const select = byId("paper-other-size");
  const others = sizes.filter((size) => !MAIN_PAPER_SIZES.includes(size));
  select.replaceChildren(
    ...others.map((size) => el("option", { value: size, text: titleCase(size) })),
    el("option", { value: "custom", text: "Custom size" }),
  );
}

function buildProviders(providers) {
  const select = byId("provider");
  select.replaceChildren(
    el("option", { value: "", text: "Use style default" }),
    ...providers.map((provider) =>
      el("option", {
        value: provider.id,
        disabled: provider.configured === false,
        text: `${PROVIDER_LABELS[provider.id] || titleCase(provider.id)}${
          provider.configured === false ? " · needs API key" : ""
        }`,
      }),
    ),
  );
}

function buildStyleGrid(styles, providers) {
  const configured = new Map(providers.map((provider) => [provider.id, provider.configured]));
  byId("style-grid").replaceChildren(
    ...styles.map((style) => {
      const available = configured.get(style.default_provider) !== false;
      const providerLabel = PROVIDER_LABELS[style.default_provider] || style.default_provider;
      let visual;
      if (style.thumbnail) {
        visual = el("img", {
          className: "style-card__thumb",
          src: style.thumbnail,
          alt: "",
          width: 320,
          height: 240,
          loading: "lazy",
        });
      } else {
        visual = el("span", { className: "style-card__thumb style-card__swatch", "aria-hidden": "true" });
        visual.style.setProperty("--swatch-paper", style.paper);
        visual.style.setProperty("--swatch-ink", style.ink);
        visual.style.setProperty("--swatch-route", style.route);
      }
      return el(
        "label",
        { className: "style-card" },
        el("input", { type: "radio", name: "style_name", value: style.id, disabled: !available }),
        el(
          "span",
          { className: "style-card__body" },
          visual,
          el(
            "span",
            { className: "style-card__words" },
            el("strong", { text: style.label }),
            el("small", { text: available ? providerLabel : `${providerLabel} · needs API key` }),
          ),
        ),
      );
    }),
  );
}

function buildDetailPresets() {
  byId("detail-presets").replaceChildren(
    ...detailPresets.map((preset) =>
      el(
        "label",
        {},
        el("input", { type: "radio", name: "ui_detail", value: preset.id }),
        el("span", { text: preset.label }),
      ),
    ),
  );
}

function buildReliefPresets() {
  byId("relief-presets").replaceChildren(
    ...reliefPresets.map((preset) =>
      el(
        "label",
        { className: "preset" },
        el("input", { type: "radio", name: "ui_relief_preset", value: preset.id }),
        el(
          "span",
          { className: "preset__body" },
          el(
            "span",
            { className: "preset__words" },
            el("strong", { text: preset.label }),
            el("small", { text: preset.help }),
          ),
          el("span", { className: "preset__dot", "aria-hidden": "true" }),
        ),
      ),
    ),
  );
}

// --- Reading and writing values -----------------------------------------

function setField(form, name, value) {
  const item = form.elements.namedItem(name);
  if (!item) return;
  if (item instanceof RadioNodeList || item.type === "radio") {
    setRadio(form, name, value);
  } else if (item.type === "checkbox") {
    item.checked = Boolean(value);
  } else {
    item.value = value ?? "";
  }
}

function readForm(form, numeric) {
  const values = {};
  for (const element of form.elements) {
    const { name, type } = element;
    if (!name || name.startsWith("ui_") || type === "button" || type === "submit") continue;
    if (type === "radio") {
      if (element.checked) values[name] = numeric.has(name) ? Number(element.value) : element.value;
    } else if (type === "checkbox") {
      values[name] = element.checked;
    } else if (numeric.has(name) || type === "number" || type === "range") {
      values[name] = element.value === "" ? Number.NaN : Number(element.value);
    } else {
      values[name] = element.value;
    }
  }
  return values;
}

function paperSize() {
  const choice = radioValue(posterForm, "ui_paper");
  if (choice && choice !== "other") return choice;
  const other = byId("paper-other-size").value;
  if (other && other !== "custom") return other;
  return `${byId("paper-width").value}x${byId("paper-height").value}${byId("paper-unit").value}`;
}

function trackColorChoice() {
  return radioValue(posterForm, "ui_track_color") || "style";
}

/** The API config for one product, exactly as POST /api/renders expects it. */
export function collectConfig(product = state.product) {
  if (product === "relief") {
    return { ...readForm(reliefForm, numericFields.relief), output_format: "3mf" };
  }
  const values = readForm(posterForm, numericFields.poster);
  const track = trackColorChoice();
  values.provider = values.provider || null;
  values.paper_size = paperSize();
  values.route_color = track === "custom" ? byId("custom-route-color").value.toUpperCase() : null;
  values.route_color_mode = track === "palette" ? "palette" : "single";
  values.route_order = routeOrderChoice() === "auto" ? "auto" : "input";
  return values;
}

function applyPoster(values) {
  for (const [name, value] of Object.entries(values)) setField(posterForm, name, value);
  const paper = String(values.paper_size || "A3").toUpperCase();
  if (MAIN_PAPER_SIZES.includes(paper)) {
    setRadio(posterForm, "ui_paper", paper);
  } else {
    setRadio(posterForm, "ui_paper", "other");
    const select = byId("paper-other-size");
    if ([...select.options].some((option) => option.value === paper)) {
      select.value = paper;
    } else {
      select.value = "custom";
      const match = paper.match(/^([\d.]+)\s*[X×]\s*([\d.]+)\s*(MM|CM|IN)$/i);
      if (match) {
        byId("paper-width").value = match[1];
        byId("paper-height").value = match[2];
        byId("paper-unit").value = match[3].toLowerCase();
      }
    }
  }
  const track =
    values.route_color_mode === "palette" ? "palette" : values.route_color ? "custom" : "style";
  setRadio(posterForm, "ui_track_color", track);
  if (values.route_color) byId("custom-route-color").value = values.route_color;
}

function applyRelief(values) {
  for (const [name, value] of Object.entries(values)) setField(reliefForm, name, value);
}

function known(saved, reference) {
  if (!saved || typeof saved !== "object") return {};
  return Object.fromEntries(Object.entries(saved).filter(([name]) => name in reference));
}

function repairInvalid(form, reference) {
  for (const element of form.elements) {
    if (element.name in reference && element.type !== "radio" && !element.checkValidity()) {
      setField(form, element.name, reference[element.name]);
    }
  }
}

// --- Persistence --------------------------------------------------------

function loadSaved() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "null");
    return saved?.version === STORAGE_VERSION ? saved : {};
  } catch {
    return {};
  }
}

let currentTabs = {};

export function rememberTab(product, tab) {
  currentTabs = { ...currentTabs, [product]: tab };
  persist();
}

export const persist = debounce(() => {
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: STORAGE_VERSION,
        product: state.product,
        routeOrder: routeOrderChoice(),
        tabs: { ...savedInterface.tabs, ...currentTabs },
        poster: collectConfig("poster"),
        relief: collectConfig("relief"),
      }),
    );
  } catch {
    // Settings still work for this visit when storage is unavailable or full.
  }
}, 300);

export function resetSettings() {
  applyPoster(defaults.poster);
  applyRelief(defaults.relief);
  setRadio(posterForm, "ui_route_order", "auto");
  clearInvalid(posterForm);
  clearInvalid(reliefForm);
  syncSettingsUI();
  persist();
  emit("order-changed");
  emit("settings-changed", { product: "poster", exportOnly: false });
  emit("settings-changed", { product: "relief", exportOnly: false });
}

// --- Change handling ------------------------------------------------------

function onFieldChange(event) {
  const target = event.target;
  const form = target.form;
  if (form !== posterForm && form !== reliefForm) return;
  const product = form === reliefForm ? "relief" : "poster";
  if (target.getAttribute("aria-invalid") === "true" && target.checkValidity()) {
    target.removeAttribute("aria-invalid");
  }
  if (target.name === "ui_detail" && event.type === "change") applyPreset(detailPresets, target.value, posterForm);
  if (target.name === "ui_relief_preset" && event.type === "change") {
    applyPreset(reliefPresets, target.value, reliefForm);
  }
  if (target.name === "ui_track_color" && target.value === "custom" && event.type === "change") {
    byId("custom-route-color").value = selectedStyle()?.route || byId("custom-route-color").value;
  }
  syncSettingsUI();
  persist();
  if (target.name === "ui_route_order") emit("order-changed");
  emit("settings-changed", { product, exportOnly: EXPORT_ONLY_FIELDS.has(target.name) });
}

function applyPreset(presets, id, form) {
  const preset = presets.find((item) => item.id === id);
  if (!preset) return;
  for (const [name, value] of Object.entries(preset.values)) setField(form, name, value);
}

function matchingPreset(presets, values) {
  return presets.find((preset) =>
    Object.entries(preset.values).every(([name, value]) => Number(values[name]) === Number(value)),
  );
}

// --- Derived interface state -----------------------------------------------

/** Colors of the stages in display order, as the poster or relief will draw them. */
export function stageColors(count) {
  if (state.product === "relief") return Array(count).fill(byId("relief-track-color").value);
  const style = selectedStyle();
  const track = trackColorChoice();
  if (track === "custom") return Array(count).fill(byId("custom-route-color").value);
  if (track === "palette" && style?.route_palette?.length) {
    return Array.from({ length: count }, (_, index) => style.route_palette[index % style.route_palette.length]);
  }
  return Array(count).fill(style?.route || "#E4431B");
}

/** Width / height of the preview frame for the active product. */
export function frameAspect(product = state.product) {
  if (product === "relief") {
    const width = Number(byId("relief-width-mm").value);
    const depth = Number(byId("relief-depth-mm").value);
    return width > 0 && depth > 0 ? width / depth : 1;
  }
  const paper = paperSize();
  let ratio = PAPER_RATIOS[paper];
  if (!ratio) {
    const match = paper.match(/^([\d.]+)x([\d.]+)/i);
    ratio = match ? Number(match[1]) / Number(match[2]) : PAPER_RATIOS.A3;
  }
  if (!Number.isFinite(ratio) || ratio <= 0) ratio = PAPER_RATIOS.A3;
  return radioValue(posterForm, "orientation") === "portrait"
    ? Math.min(ratio, 1 / ratio)
    : Math.max(ratio, 1 / ratio);
}

function paperLabel() {
  const paper = paperSize();
  return PAPER_RATIOS[paper] ? titleCase(paper).replace("Letter", "Letter") : paper.toLowerCase();
}

/** Label/value pairs describing what an export will produce. */
export function exportSummary(product = state.product) {
  if (product === "relief") {
    const config = collectConfig("relief");
    const preset = matchingPreset(reliefPresets, config);
    return [
      ["Size", `${config.width_mm} × ${config.depth_mm} mm`],
      ["Preset", preset?.label || "Custom"],
      ["Colors", "4 filaments"],
      ["Format", "3MF"],
    ];
  }
  const config = collectConfig("poster");
  const detail = matchingPreset(detailPresets, config);
  const format = config.output_format.toUpperCase();
  return [
    ["Paper", `${paperLabel()} · ${titleCase(config.orientation)}`],
    ["Style", selectedStyle()?.label || config.style_name],
    ["Detail", detail?.label || "Custom"],
    ["Format", config.output_format === "pdf" ? format : `${format} · ${config.dpi} dpi`],
  ];
}

export function statusSummary(product = state.product) {
  if (product === "relief") {
    const config = collectConfig("relief");
    const preset = matchingPreset(reliefPresets, config);
    return `${config.width_mm} × ${config.depth_mm} mm · ${preset?.label || "Custom"} · 3MF`;
  }
  const config = collectConfig("poster");
  return `${paperLabel()} · ${titleCase(config.orientation)} · ${selectedStyle()?.label || ""}`;
}

export function syncSettingsUI() {
  const poster = collectConfig("poster");
  const relief = collectConfig("relief");

  byId("route-width-output").textContent = `${poster.route_width} pt`;
  byId("padding-output").textContent = `${poster.padding_percent}%`;
  byId("jpeg-quality-output").textContent = poster.jpeg_quality;
  byId("terrain-split-output").textContent = `${relief.terrain_split_percent}% height`;

  const otherPaper = radioValue(posterForm, "ui_paper") === "other";
  byId("paper-other").hidden = !otherPaper;
  byId("custom-paper").hidden = !(otherPaper && byId("paper-other-size").value === "custom");

  const track = trackColorChoice();
  byId("custom-color-field").hidden = track !== "custom";
  byId("track-color-help").textContent = TRACK_COLOR_HELP[track];
  const swatchColors =
    track === "palette" ? stagePalette() : track === "custom" ? [] : [selectedStyle()?.route || "#E4431B"];
  byId("track-swatches").replaceChildren(
    ...swatchColors.map((color) => el("span", { style: { background: color } })),
  );
  byId("route-order-help").textContent = ROUTE_ORDER_HELP[routeOrderChoice()];

  byId("dpi-field").hidden = poster.output_format === "pdf";
  byId("jpeg-quality-field").hidden = poster.output_format !== "jpeg";

  const providerInfo = (state.config?.providers || []).find((item) => item.id === poster.provider);
  byId("provider-status").textContent = poster.provider
    ? `${PROVIDER_LABELS[poster.provider] || poster.provider} replaces the style's map.`
    : "The selected style chooses its default provider.";
  if (providerInfo?.configured === false) {
    byId("provider-status").textContent = "This provider needs an API key on the server.";
  }

  const detail = matchingPreset(detailPresets, poster);
  setRadio(posterForm, "ui_detail", detail?.id ?? "");
  byId("detail-help").textContent = detail
    ? detail.help
    : "Custom detail from the expert settings below.";
  const reliefPreset = matchingPreset(reliefPresets, relief);
  setRadio(reliefForm, "ui_relief_preset", reliefPreset?.id ?? "");

  const diagram = document.querySelector(".layers-diagram");
  diagram.style.setProperty("--relief-low", relief.low_color);
  diagram.style.setProperty("--relief-high", relief.high_color);
  diagram.style.setProperty("--relief-water", relief.water_color);
  diagram.style.setProperty("--relief-track", relief.track_color);

  const title = poster.title || "New map";
  byId("document-title").textContent = title;
  document.title = `${title} · Outdoor Maps Plot`;
}

function stagePalette() {
  const palette = selectedStyle()?.route_palette || [];
  return palette.length ? palette : [selectedStyle()?.route || "#E4431B"];
}

// --- Validation -------------------------------------------------------------

function fieldLabel(element) {
  const label = element.id ? document.querySelector(`label[for="${element.id}"]`) : null;
  const text = label?.childNodes[0]?.textContent?.trim() || label?.textContent?.trim();
  return text || element.name.replaceAll("_", " ");
}

function clearInvalid(form) {
  for (const element of form.elements) element.removeAttribute?.("aria-invalid");
}

/**
 * Check one product's settings. Returns a list of `{ element, message }`; the
 * invalid controls are marked with aria-invalid.
 */
export function validate(product) {
  const form = formFor(product);
  clearInvalid(form);
  const customPaper = !byId("custom-paper").hidden;
  const problems = [];
  for (const element of form.elements) {
    if (!element.name || element.type === "radio" || element.type === "button") continue;
    if (element.name.startsWith("ui_paper_") && !customPaper) continue;
    if (!element.checkValidity()) {
      problems.push({ element, message: `${fieldLabel(element)}: ${element.validationMessage}` });
    }
  }
  if (product === "relief") {
    const colors = ["low_color", "high_color", "water_color", "track_color"].map((name) =>
      reliefForm.elements.namedItem(name).value.toUpperCase(),
    );
    if (new Set(colors).size !== colors.length) {
      problems.push({
        element: byId("relief-track-color"),
        message: "Filament colors: each of the four colors must be different.",
      });
    }
  }
  for (const { element } of problems) element.setAttribute("aria-invalid", "true");
  return problems;
}

/** An error object listing validation problems, for showAlert. */
export function validationError(problems) {
  const error = new Error("Fix the highlighted settings first.");
  error.details = problems.map((problem) => problem.message);
  return error;
}
