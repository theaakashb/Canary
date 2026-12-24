// The public demo has no Uptime Kuma import page: its route leads back to the
// board, and the site build swaps this stub for the real page so neither its
// code nor sql.js's WASM reaches dist-site.
export function ImportPage(): null {
  return null;
}
