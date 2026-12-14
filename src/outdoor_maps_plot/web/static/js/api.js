// JSON API client and render-job tracking (server-sent events with polling fallback).

const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "expired"]);

export class ApiError extends Error {
  constructor(message, { code = "request_failed", details = [], status = 0 } = {}) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export async function api(url, { method = "GET", json, body } = {}) {
  const headers = { "X-Requested-With": "XMLHttpRequest" };
  if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      body: json !== undefined ? JSON.stringify(json) : body,
    });
  } catch {
    throw new ApiError("The server could not be reached. Check that it is running and try again.", {
      code: "network_error",
    });
  }
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("json") ? await response.json() : null;
  if (!response.ok) {
    const error = payload?.error || {};
    throw new ApiError(error.message || `Request failed (${response.status})`, {
      code: error.code,
      details: error.details || [],
      status: response.status,
    });
  }
  return payload;
}

export function deleteQuietly(url) {
  return api(url, { method: "DELETE" }).catch(() => {});
}

/**
 * Follow one render job until it finishes.
 *
 * Returns `{ promise, stop }`. The promise resolves with the job's full status
 * (including its artifact) once it reaches a terminal state, and rejects with
 * `code === "stopped"` when `stop()` is called first.
 */
export function trackJob(accepted, onProgress) {
  let source = null;
  let timer = null;
  let done = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const cleanup = () => {
    source?.close();
    source = null;
    window.clearInterval(timer);
    timer = null;
  };

  const fail = (error) => {
    if (done) return;
    done = true;
    cleanup();
    rejectPromise(error);
  };

  const finish = async () => {
    if (done) return;
    done = true;
    cleanup();
    try {
      resolvePromise(await api(accepted.status_url));
    } catch (error) {
      rejectPromise(error);
    }
  };

  const handle = (payload) => {
    if (done) return;
    onProgress?.(payload);
    if (TERMINAL.has(payload.status)) finish();
  };

  const poll = () => {
    if (timer || done) return;
    const tick = async () => {
      try {
        handle(await api(accepted.status_url));
      } catch (error) {
        fail(error);
      }
    };
    tick();
    timer = window.setInterval(tick, 1500);
  };

  if ("EventSource" in window && accepted.events_url) {
    source = new EventSource(accepted.events_url);
    source.addEventListener("progress", (event) => {
      try {
        handle(JSON.parse(event.data));
      } catch {
        source?.close();
        source = null;
        poll();
      }
    });
    source.addEventListener("error", () => {
      source?.close();
      source = null;
      poll();
    });
  } else {
    poll();
  }

  return {
    promise,
    stop() {
      fail(new ApiError("Tracking stopped", { code: "stopped" }));
    },
  };
}

export async function startRender(request) {
  return api("/api/renders", { method: "POST", json: request });
}
