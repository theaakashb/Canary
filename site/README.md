# The public page

`site/` is Canary's public page: one opening sentence, the real dashboard
running on a stand-in API with invented monitors, the guided tour, and how to
run Canary yourself. Its build is separate from the app's, so nothing of it
ends up in the Worker or the container.

## Build

```sh
SITE_URL=https://example.com npm run build:site
```

`SITE_URL` is the page's public address. The build writes `dist-site/` and
fills it into the link-preview tags; without it the build stops with an error.
The output uses relative addresses, so it works at the root of a domain or in
a folder.

## Serve locally

```sh
node site/serve.mjs
```

It serves `dist-site/` at http://127.0.0.1:4173/ with the headers from
`dist-site/_headers`, including the Content-Security-Policy.

## Check it

With Playwright for Python installed:

```sh
python site/verify.py
```

It drives the built page in headless Chromium, fails on any request that is
not one of the page's own files, and writes pictures to `site-shots/`.

## Deploy

The page is its own static-assets Worker, named `canary-site`, configured in
`site/cloudflare.config.ts` with no Worker script. It is separate from the
app's `cloudflare.config.ts`:

```sh
cd site && npx cf deploy ../dist-site
```

## How the demo works

- `standin.ts` answers every request the dashboard makes, in this browser. No
  request leaves the page: `_headers` sets `connect-src 'none'`.
- `tour.ts` runs the five-step guided tour around the real dashboard.
- `main.tsx` mounts the real `src/client/` app with its one injected request
  function and a hash-based router, so the demo's screens can be reloaded and
  shared at any path.
- State lives in `localStorage` under `canary.demo.v1` and survives a reload;
  "Start over" resets it. Blocked or full storage leaves the demo working in
  memory.
- Fonts and the link picture are copied into `site/public/`; their licences
  are kept next to them, and `public/third-party-notices.txt` covers the
  bundled Preact code.
