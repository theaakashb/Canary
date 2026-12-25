// Public entry points for the Uptime Kuma importer (part 1: parser and
// planner). sql.js is imported lazily inside readDatabase, so only the import
// page pays for the WASM bundle.

import { KumaImportError, MAX_JSON_BYTES, type KumaImportOptions } from "./kuma-types.ts";
import { bytesToMiB, readBackupJson, readDatabase, startsWithSqliteHeader, toBytes, type RawSnapshot } from "./kuma-parse.ts";

export * from "./kuma-types.ts";
export { HEADER_BYTES, bytesToMiB, startsWithSqliteHeader, type RawSnapshot } from "./kuma-parse.ts";
export { buildCreateRequests, buildPreview } from "./kuma-preview.ts";

export type KumaImportInput = string | Uint8Array | ArrayBuffer | ArrayBufferView;

/**
 * Auto-detect the input and read it once: SQLite bytes for a kuma.db, or JSON
 * text/bytes for a v1 backup. Anything else gets a clear error. The snapshot
 * can then be turned into a preview with buildPreview, for example after the
 * user changes a secret opt-in, without reading the file again.
 */
export async function readKumaSnapshot(input: KumaImportInput, options: KumaImportOptions): Promise<RawSnapshot> {
  if (typeof input === "string") return readBackupJson(input, options);
  const bytes = toBytes(input);
  if (startsWithSqliteHeader(bytes)) return readDatabase(bytes, options);
  if (bytes.byteLength === 0) {
    throw new KumaImportError("invalid_file", "File is empty. Choose an Uptime Kuma kuma.db or a v1 JSON backup.");
  }
  const limit = options.maxJsonBytes ?? MAX_JSON_BYTES;
  if (bytes.byteLength > limit) {
    throw new KumaImportError(
      "file_too_large",
      `File is ${bytesToMiB(bytes.byteLength)}; the import limit is ${bytesToMiB(limit)}.`,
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
