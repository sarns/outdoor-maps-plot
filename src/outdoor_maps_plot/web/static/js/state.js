// Application state shared between modules, plus a tiny event bus.
//
// Events:
//   "settings-changed"  { product, exportOnly }  a setting changed
//   "product-changed"   { product }              poster <-> 3D relief
//   "routes-changed"    {}                       upload added, replaced or removed
//   "order-changed"     {}                       stage order or manual sequence changed

export const state = {
  /** Server configuration from /api/config. */
  config: null,
  /** "poster" or "relief". */
  product: "poster",
  /** Files the current upload was made from, as { file, key } in upload order. */
  files: [],
  /** The current upload response, or null. */
  upload: null,
  /** Manual stage order as route indices into `upload.routes`, or null. */
  manualOrder: null,
};

const bus = new EventTarget();

export function emit(name, detail = {}) {
  bus.dispatchEvent(new CustomEvent(name, { detail }));
}

export function on(name, handler) {
  bus.addEventListener(name, (event) => handler(event.detail));
}
