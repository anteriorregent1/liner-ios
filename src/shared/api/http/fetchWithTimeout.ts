import { ApiError } from "../apiError";

export const DEFAULT_TIMEOUT_MS = 15000;

function isCapacitorNative(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return typeof cap?.isNativePlatform === "function" ? cap.isNativePlatform() : false;
}

export async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const userSignal = init?.signal;
  if (userSignal?.aborted) {
    throw userSignal.reason ?? new DOMException("Aborted", "AbortError");
  }

  // CapacitorHttp patches window.fetch and passes `init` over WKWebView's postMessage bridge,
  // which throws DataCloneError if `signal` (AbortSignal) is attached. Use Promise.race on native.
  if (isCapacitorNative()) {
    const { signal: _dropSignal, ...nativeInit } = init ?? {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | null = null;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new ApiError(
            0,
            "Request timed out. Please check your network connection.",
            "TIMEOUT_ERROR",
          ),
        );
      }, timeoutMs);
    });

    const abortPromise = userSignal
      ? new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(userSignal.reason ?? new DOMException("Aborted", "AbortError"));
          userSignal.addEventListener("abort", onAbort, { once: true });
        })
      : null;

    try {
      const fetchPromise = fetch(url, nativeInit).catch((err) => {
        console.error("[fetchWithTimeout] Native fetch failed:", url, err);
        throw new ApiError(
          0,
          err instanceof Error ? err.message : "Network error. Unable to reach server.",
          "NETWORK_ERROR",
        );
      });

      const racers: Promise<Response>[] = [fetchPromise, timeoutPromise];
      if (abortPromise) racers.push(abortPromise);
      return await Promise.race(racers);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (userSignal && onAbort) {
        userSignal.removeEventListener("abort", onAbort);
      }
    }
  }

  const controller = new AbortController();
  let didTimeout = false;

  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let onUserAbort: (() => void) | null = null;
  if (userSignal) {
    if (userSignal.aborted) {
      clearTimeout(timer);
      controller.abort(userSignal.reason);
    } else {
      onUserAbort = () => {
        clearTimeout(timer);
        controller.abort(userSignal.reason);
      };
      userSignal.addEventListener("abort", onUserAbort);
    }
  }

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (didTimeout) {
      throw new ApiError(
        0,
        "Request timed out. Please check your network connection.",
        "TIMEOUT_ERROR",
      );
    }
    if (userSignal?.aborted) throw err;
    throw new ApiError(
      0,
      "Network error. Unable to reach server.",
      "NETWORK_ERROR",
    );
  } finally {
    clearTimeout(timer);
    if (userSignal && onUserAbort) {
      userSignal.removeEventListener("abort", onUserAbort);
    }
  }
}
