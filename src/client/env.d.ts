// Stylesheets are imported for their side effect; Vite bundles them.
declare module "*.css";

// A file imported for its URL only (the sql.js WASM on the import page).
declare module "*.wasm?url" {
  const url: string;
  export default url;
}
