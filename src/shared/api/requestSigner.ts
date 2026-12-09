import { SIGNER_WASM_BASE64 } from "../../../electron/signer";

// signs outgoing api requests with canonical headers: x-liner-signature, timestamp, nonce
export interface SignedHeaders {
  "x-liner-signature"?: string;
  "x-liner-timestamp"?: string;
  "x-liner-nonce"?: string;
}

// maintains clock delta between client and server (ms)
let serverTimeOffsetMs = 0;

// parses date header from server response and calculates clock delta
export function syncServerTime(dateHeaderOrMs: string | number | Date): number {
  const serverMs =
    typeof dateHeaderOrMs === "number"
      ? dateHeaderOrMs
      : typeof dateHeaderOrMs === "string"
        ? Date.parse(dateHeaderOrMs)
        : dateHeaderOrMs.getTime();

  if (!Number.isNaN(serverMs) && serverMs > 0) {
    serverTimeOffsetMs = serverMs - Date.now();
    // notify electron main process to sync its native signer clock
    if (typeof window !== "undefined" && window.linerElectron?.syncServerTime) {
      window.linerElectron.syncServerTime(serverMs).catch(() => {});
    }
  }
  return serverTimeOffsetMs;
}

export function getServerTimeOffset(): number {
  return serverTimeOffsetMs;
}

export function getAdjustedTimestamp(): number {
  return Math.floor((Date.now() + serverTimeOffsetMs) / 1000);
}

function isElectron(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.linerElectron?.signRequest === "function"
  );
}

interface WasmSignerExports {
  liner_alloc: (len: number) => number;
  liner_dealloc: (ptr: number, len: number) => void;
  liner_get_result_ptr: () => number;
  liner_get_result_len: () => number;
  liner_sign_request: (
    method_ptr: number,
    method_len: number,
    path_ptr: number,
    path_len: number,
    body_ptr: number,
    body_len: number,
    timestamp: bigint,
    nonce_ptr: number,
    nonce_len: number,
  ) => number;
  memory: WebAssembly.Memory;
}

let browserWasmExports: WasmSignerExports | null = null;
let browserWasmPromise: Promise<WasmSignerExports> | null = null;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function getBrowserWasmExports(): Promise<WasmSignerExports> {
  if (browserWasmExports) return browserWasmExports;
  if (!browserWasmPromise) {
    browserWasmPromise = (async () => {
      const binaryStr = atob(SIGNER_WASM_BASE64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const { instance } = await WebAssembly.instantiate(bytes.buffer, {});
      browserWasmExports = instance.exports as unknown as WasmSignerExports;
      return browserWasmExports;
    })();
  }
  return browserWasmPromise;
}

function generateNonceHex(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function passStringToWasm(
  exports: WasmSignerExports,
  str: string,
): { ptr: number; len: number; free: () => void } {
  const bytes = textEncoder.encode(str);
  const ptr = exports.liner_alloc(bytes.length);
  const memoryView = new Uint8Array(exports.memory.buffer, ptr, bytes.length);
  memoryView.set(bytes);
  return {
    ptr,
    len: bytes.length,
    free: () => exports.liner_dealloc(ptr, bytes.length),
  };
}

function readResultFromWasm(exports: WasmSignerExports): string {
  const ptr = exports.liner_get_result_ptr();
  const len = exports.liner_get_result_len();
  if (!ptr || len === 0) return "";
  const memoryView = new Uint8Array(exports.memory.buffer, ptr, len);
  return textDecoder.decode(memoryView);
}

async function signRequestInBrowser(
  method: string,
  cleanPath: string,
  body: string,
  timestamp: number,
): Promise<SignedHeaders> {
  const wasm = await getBrowserWasmExports();
  const nonce = generateNonceHex();

  const methodBuf = passStringToWasm(wasm, method);
  const pathBuf = passStringToWasm(wasm, cleanPath);
  const bodyBuf = passStringToWasm(wasm, body);
  const nonceBuf = passStringToWasm(wasm, nonce);

  try {
    const code = wasm.liner_sign_request(
      methodBuf.ptr,
      methodBuf.len,
      pathBuf.ptr,
      pathBuf.len,
      bodyBuf.ptr,
      bodyBuf.len,
      BigInt(timestamp),
      nonceBuf.ptr,
      nonceBuf.len,
    );

    if (code !== 0) {
      throw new Error(`wasm sign_request failed with code ${code}`);
    }

    const signature = readResultFromWasm(wasm);
    return {
      "x-liner-signature": signature,
      "x-liner-timestamp": String(timestamp),
      "x-liner-nonce": nonce,
    };
  } finally {
    methodBuf.free();
    pathBuf.free();
    bodyBuf.free();
    nonceBuf.free();
  }
}

export async function signApiRequest(
  method: string,
  path: string,
  body?: string | null,
  customTimestamp?: number,
): Promise<SignedHeaders> {
  const cleanMethod = method.toUpperCase().trim();
  const cleanPath = path.split("?")[0].trim();
  const timestamp = customTimestamp ?? getAdjustedTimestamp();

  if (isElectron()) {
    try {
      const res = await window.linerElectron!.signRequest({
        method: cleanMethod,
        path: cleanPath,
        body: body ?? undefined,
        timestamp,
      });

      if (res && res.error) {
        console.error("[Signer] Native signer error:", res.error);
      } else if (res && res.signature) {
        return {
          "x-liner-signature": res.signature,
          "x-liner-timestamp": String(res.timestamp ?? timestamp),
          "x-liner-nonce": res.nonce,
        };
      }
    } catch (err) {
      console.error("[Signer] IPC signRequest call failed:", err);
    }
    return {};
  }

  try {
    return await signRequestInBrowser(
      cleanMethod,
      cleanPath,
      body ?? "",
      timestamp,
    );
  } catch (err) {
    console.error("[Signer] Browser WASM signRequest failed:", err);
    return {};
  }
}
