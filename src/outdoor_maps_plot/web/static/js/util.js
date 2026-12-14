// Small DOM and formatting helpers shared by every module.

export const byId = (id) => document.getElementById(id);

export function el(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "className") element.className = value;
    else if (name === "text") element.textContent = value;
    else if (name === "style" && typeof value === "object") Object.assign(element.style, value);
    else if (name.startsWith("on") && typeof value === "function") {
      element.addEventListener(name.slice(2).toLowerCase(), value);
    } else element.setAttribute(name, value === true ? "" : String(value));
  }
  element.append(...children.filter((child) => child !== null && child !== undefined));
  return element;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function svgIcon(pathData, className = "") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  for (const d of [].concat(pathData)) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function svgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

export function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function formatNumber(value, maximumFractionDigits = 1) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(Number(value) || 0);
}

export function titleCase(value) {
  return String(value)
    .toLowerCase()
    .replace(/(^|[-_ ])\w/g, (letter) => letter.toUpperCase());
}

export function debounce(callback, delay) {
  let timer = null;
  const debounced = (...args) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => callback(...args), delay);
  };
  debounced.cancel = () => window.clearTimeout(timer);
  return debounced;
}

/** Show an error inside an inline alert next to the action that caused it. */
export function showAlert(element, error, title) {
  element.replaceChildren();
  if (title) element.append(el("strong", { text: title }));
  element.append(el("span", { text: error?.message || String(error) }));
  const details = (error?.details || [])
    .map((detail) => (typeof detail === "string" ? detail : detail?.message || detail?.msg))
    .filter(Boolean);
  if (details.length) element.append(el("ul", {}, ...details.map((text) => el("li", { text }))));
  element.hidden = false;
}

export function hideAlert(element) {
  element.hidden = true;
  element.replaceChildren();
}

export function setRadio(form, name, value) {
  const radios = form.elements.namedItem(name);
  if (!radios) return false;
  const list = radios instanceof RadioNodeList ? [...radios] : [radios];
  let matched = false;
  for (const radio of list) {
    radio.checked = String(radio.value) === String(value);
    matched ||= radio.checked;
  }
  return matched;
}

export function radioValue(form, name) {
  const radios = form.elements.namedItem(name);
  if (!radios) return null;
  if (radios instanceof RadioNodeList) return radios.value || null;
  return radios.checked ? radios.value : null;
}
