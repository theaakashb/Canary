import { buildPreview, readKumaSnapshot, type KumaImportInput, type KumaImportOptions, type KumaPreview } from "../../src/import/kuma.ts";
import { readBackupJson } from "../../src/import/kuma-parse.ts";

/** Read a file of any kind and preview it, as the import page does. */
export async function parseKumaImport(input: KumaImportInput, options: KumaImportOptions): Promise<KumaPreview> {
  return buildPreview(await readKumaSnapshot(input, options), options);
}

/** The same for a JSON backup, for tests that do not wait. */
export function parseKumaBackupJson(input: string, options: KumaImportOptions): KumaPreview {
  return buildPreview(readBackupJson(input, options), options);
}
