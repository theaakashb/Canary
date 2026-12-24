// Public entry points for the Uptime Kuma importer (part 1: parser and
// planner). sql.js is imported lazily inside readDatabase, so only the import
// page pays for the WASM bundle.

import { KumaImportError, type KumaImportOptions, type KumaPreview } from "./kuma-types.ts";
import { readBackupJson, readDatabase, type RawSnapshot } from "./kuma-parse.ts";
import { buildPreview } from "./kuma-preview.ts";

export * from "./kuma-types.ts";
export type { RawSnapshot } from "./kuma-parse.ts";
export { buildCreateRequests, buildPreview } from "./kuma-preview.ts";

const SQLITE_HEADER = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
];

export type KumaImportInput = string | Uint8Array | ArrayBuffer | ArrayBufferView;

function hasSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER.length) return false;
  for (let i = 0; i < SQLITE_HEADER.length; i++) {
    if (bytes[i] !== SQLITE_HEADER[i]) return false;
  }
  return true;
}

function inputBytes(input: Exclude<KumaImportInput, string>): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

/** Parse an Uptime Kuma SQLite database (v1 or v2) into a preview. */
export async function parseKumaDatabase(
  input: Exclude<KumaImportInput, string>,
  options: KumaImportOptions,
): Promise<KumaPreview> {
  const snapshot = await readDatabase(input, options);
  return buildPreview(snapshot, options);
}

/** Parse an Uptime Kuma v1 JSON backup into a preview. */
export function parseKumaBackupJson(input: KumaImportInput, options: KumaImportOptions): KumaPreview {
  const snapshot = readBackupJson(input, options);
  return buildPreview(snapshot, options);
}

/**
 * Auto-detect the input and read it once: SQLite bytes for a kuma.db, or JSON
 * text/bytes for a v1 backup. Anything else gets a clear error. The snapshot
 * can then be turned into a preview with buildPreview, for example after the
 * user changes a secret opt-in, without reading the file again.
 */
export async function readKumaSnapshot(input: KumaImportInput, options: KumaImportOptions): Promise<RawSnapshot> {
  if (typeof input === "string") return readBackupJson(input, options);
  const bytes = inputBytes(input);
  if (hasSqliteHeader(bytes)) return readDatabase(bytes, options);
  if (bytes.byteLength === 0) {
    throw new KumaImportError("invalid_file", "File is empty. Choose an Uptime Kuma kuma.db or a v1 JSON backup.");
  }
  const limit = options.maxJsonBytes ?? 32 * 1024 * 1024;
  if (bytes.byteLength > limit) {
    throw new KumaImportError(
      "file_too_large",
      `File is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MiB; the import limit is ${(limit / (1024 * 1024)).toFixed(1)} MiB.`,
    );
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8").decode(bytes);
  } catch {
    throw new KumaImportError("invalid_file", "File is neither a SQLite database nor a JSON backup.");
  }
  if (text.trimStart().startsWith("{")) return readBackupJson(text, options);
  throw new KumaImportError(
    "invalid_file",
    "File is not a SQLite database or a JSON backup. Choose an Uptime Kuma kuma.db or a v1 JSON backup.",
  );
}

/**
 * Auto-detect the input: SQLite bytes for a kuma.db, or JSON text/bytes for a
 * v1 backup. Anything else gets a clear error.
 */
export async function parseKumaImport(input: KumaImportInput, options: KumaImportOptions): Promise<KumaPreview> {
  const snapshot = await readKumaSnapshot(input, options);
  return buildPreview(snapshot, options);
}
