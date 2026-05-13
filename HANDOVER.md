# Handover

## Purpose

This project is a small local image-generation console with two providers:

- `Grok`: browser automation against `https://grok.com/imagine` using exported session cookies.
- `Google Flow`: browser automation against `https://flow.google/` using a one-time local Google sign-in, then headless reuse of the saved session.

The app is intentionally simple:

- backend: `server.js`
- frontend: `public/index.html`, `public/script.js`, `public/style.css`
- runtime: Node.js + Express + Playwright

This is not a general SDK integration. It is a local automation tool that drives real web UIs.

## Current State

What works:

- Grok image generation from pasted cookies
- Flow one-time login through local Chrome
- Flow saved session reuse for headless runs
- Flow model selection
- Flow aspect selection
- Flow version-count selection (`x1` to `x4`)
- Flow multi-image gallery display
- Result metadata summary
- Per-image download buttons
- Repeat-submit safety guard
- Flow setting verification before submit
- Flow render-settle and visual-stability checks before capture

What does not exist:

- automated test suite
- provider abstraction layer beyond the current `if (provider === ...)` split
- official API integration for Grok or Flow
- video generation

## File Map

- [server.js](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/server.js)
  Core backend, all provider automation, session handling, and API routes.
- [public/index.html](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/index.html)
  Single-page UI shell.
- [public/script.js](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/script.js)
  UI state, Flow connection controls, generate action, gallery rendering.
- [public/style.css](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/style.css)
  UI styling.
- [button-dumps.json](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/button-dumps.json)
  Ad hoc debug artifact from earlier selector work.
- [package.json](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/package.json)
  Runtime dependencies and `npm start`.
- [.gitignore](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/.gitignore)
  Ignores local session state and debug dumps.

## How It Works

### Backend

The backend serves the static frontend and exposes a very small API surface:

- `GET /api/providers/flow/status`
- `GET /api/providers/flow/models`
- `POST /api/providers/flow/connect`
- `POST /api/providers/flow/save`
- `POST /api/providers/flow/disconnect`
- `POST /api/generate`

Main backend entry points:

- `generateGrokImage(...)`
- `generateFlowImage(...)`

Important Flow helpers:

- `ensureFlowBrowser()`
- `getFlowStatus()`
- `getFlowModelState()`
- `ensureFlowWorkspace()`
- `setFlowModel()`
- `setFlowAspectRatio()`
- `setFlowCount()`
- `verifyFlowGenerationSelections()`
- `submitFlowPrompt()`
- `waitForNewFlowImages()`

### Frontend

The frontend is a single static page. The provider dropdown switches between:

- Grok auth section: raw cookie JSON paste
- Flow auth section: connect/check/save/clear session workflow

Generation UI behavior:

- Grok uses its own aspect ratio dropdown
- Flow uses separate model, aspect, and version-count controls
- Flow controls are refreshed from live project state via `/api/providers/flow/models`
- successful runs render:
  - metadata chips
  - one or more images
  - per-image download buttons

## Prerequisites

- Windows machine
- Node.js installed
- Google Chrome installed
- network access to Grok and Flow

Install dependencies:

```powershell
npm install
```

Start the app:

```powershell
node server.js
```

Default URL:

```text
http://127.0.0.1:3000
```

If `3000` is busy:

```powershell
$env:PORT='3100'
node server.js
```

## Environment Variables

Supported env vars in `server.js`:

- `PORT`
  Server port. Default: `3000`
- `FLOW_URL`
  Flow landing URL. Default: `https://flow.google/`
- `ENABLE_DEBUG_DUMPS`
  Set to `1` to write debug HTML/screenshots on failure
- `FLOW_REMOTE_DEBUG_PORT`
  Remote debugging port for the temporary Chrome sign-in browser. Default: `9222`
- `FLOW_RESULT_SETTLE_MS`
  Post-generation wait before capture. Default: `35000`
- `CHROME_PATH`
  Optional override for Chrome executable detection

## Session Storage

Local Flow session state is stored under `.sessions/`:

- `.sessions/flow-storage-state.json`
  Saved Playwright storage state used for headless Flow generation
- `.sessions/flow-chrome-profile/`
  Temporary Chrome profile used for the live Google sign-in step
- `.sessions/flow-profile/`
  Playwright profile data
- `.sessions/flow-last-url.txt`
  Last known Flow project URL to reopen during headless runs

Security note:

- Grok cookies are not persisted by the frontend; they are sent per request
- Flow session state is persisted locally on disk
- this is acceptable for a local tool, but not a safe design for a multi-user hosted product

## Provider Workflows

### Grok

User flow:

1. Export Grok/X cookies from a logged-in browser session
2. Paste the JSON array into the Grok auth box
3. Enter a prompt
4. Choose a Grok aspect ratio
5. Click `Generate With Grok`

Backend flow:

1. Start headless Chromium
2. Add normalized cookies scoped to `.grok.com`
3. Open `https://grok.com/imagine`
4. Fill the prompt
5. Optionally set aspect ratio
6. Submit
7. Wait for image output
8. Return a data URL screenshot

Fragility:

- entirely selector-driven
- depends on Grok web UI remaining recognizable
- cookie validity is outside the app's control

### Google Flow

User flow:

1. Switch provider to `Google Flow`
2. Click `Open Flow Sign-In`
3. Sign into Google in the opened Chrome window
4. Open a Flow project manually at least once if needed
5. Click `Check Status`
6. Click `Save Session`
7. Use `Refresh Models` to inspect model/aspect/count options
8. Generate headlessly from then on until the Google session expires

Backend flow:

1. Launch real Chrome with remote debugging
2. Let the user sign in manually
3. Save Playwright storage state locally
4. Close the temporary sign-in Chrome window
5. For later generations:
   - open headless Chromium with saved storage state
   - reopen the remembered Flow project URL if available
   - ensure the workspace is ready
   - optionally switch model/aspect/count
   - verify the selected settings match the request
   - fill prompt and submit
   - wait for new visual candidates
   - wait for selected candidates to become visually stable
   - return one or more data URL screenshots

Important design choice:

- login is headed on purpose because Google sign-in often blocks automated browser sessions
- generation is headless after login

## Flow-Specific Notes

The Flow automation is the most brittle part of the project.

What it currently assumes:

- a saved Flow session exists
- Flow still exposes the same or similar model/aspect/count controls
- Flow project pages still contain a usable composer and visible generated assets

Current live options previously observed for this account:

- models: `Nano Banana Pro`, `Nano Banana 2`, `Imagen 4`
- aspects: `Landscape`, `Portrait`
- counts: `x1`, `x2`, `x3`, `x4`

These are not hardcoded guarantees. They are discovered from the live project UI.

## Request and Response Shape

### `POST /api/generate`

Request body:

```json
{
  "provider": "grok",
  "prompt": "A neon city at dusk",
  "aspectRatio": "16:9",
  "cookies": []
}
```

Flow request body:

```json
{
  "provider": "flow",
  "prompt": "Editorial portrait of a singer backstage",
  "aspectRatio": "Portrait",
  "modelName": "Nano Banana Pro",
  "versionCount": "x2"
}
```

Success response shape:

```json
{
  "success": true,
  "imageUrl": "data:image/png;base64,...",
  "imageUrls": [
    "data:image/png;base64,..."
  ]
}
```

`imageUrl` is the first image for convenience.

## Known Risks and Limitations

- No automated tests. Regressions are easy to introduce.
- `server.js` is large and mixes HTTP, session management, and selector logic in one file.
- Flow and Grok are both UI automations, so upstream UI changes can break this quickly.
- Flow result capture still depends on "new visual candidate" heuristics rather than a first-class generation ID.
- Google session expiry can force the user back through the connect/save flow.
- If port `3000` is already occupied by an older Node process, the frontend can talk to a stale build and produce misleading JSON parse errors.
- Debug dumps can capture authenticated HTML or screenshots when `ENABLE_DEBUG_DUMPS=1`.

## Common Failure Modes

### Flow status says not connected

Likely causes:

- user never clicked `Save Session`
- Google session expired
- `.sessions/flow-storage-state.json` was deleted

Fix:

1. `Open Flow Sign-In`
2. sign in
3. `Check Status`
4. `Save Session`

### Flow opens but cannot find a project workspace

Likely cause:

- the remembered or guessed page is not a real project page

Fix:

1. open Flow sign-in browser
2. manually open the desired project
3. `Check Status`
4. `Save Session`

### UI says JSON parse error or `Unexpected token '<'`

Likely cause:

- old server still running on `3000`
- frontend hit an HTML error page instead of the current API

Fix:

1. stop the old Node process on `3000`
2. restart `node server.js`
3. reload the page

### Google says the browser or app is not secure

Likely cause:

- trying to automate sign-in in the wrong browser mode

Current mitigation:

- sign-in uses real Chrome with remote debugging, not a Playwright-launched login browser

### Flow returns an old image

This was partially hardened already, but if it returns, suspect:

- grid reorder
- capture heuristics drifting
- Flow changed how new assets are inserted

Debug next:

- enable `ENABLE_DEBUG_DUMPS=1`
- inspect current candidate-detection logic in `waitForNewFlowImages()` and related helpers

## QA Checklist

Minimum manual checks before handing off a change:

- start server from a clean terminal
- confirm `http://127.0.0.1:3000` loads
- Grok happy path:
  - valid cookies
  - prompt submit
  - aspect switch
  - returned image visible
- Flow auth path:
  - open sign-in Chrome
  - sign in
  - check status
  - save session
  - close Chrome
  - confirm Flow still shows connected
- Flow options path:
  - refresh models
  - confirm model dropdown populates
  - confirm aspect dropdown populates
  - confirm version count dropdown populates
- Flow generation path:
  - `Landscape` with `x1`
  - `Portrait` with `x1`
  - one multi-image run like `x2` or `x4`
- confirm gallery count matches selected Flow version count
- confirm repeated identical prompt triggers the repeat-submit warning
- confirm previous image clears when a new run starts
- confirm download button works
- confirm `Clear Session` actually forces reconnect

Recommended matrix for Flow when touching selectors:

- each available model
- `Landscape` and `Portrait`
- `x1`, `x2`, and highest available count

## Debugging Tips

- If something breaks, start with `server.js` because almost all logic lives there.
- Selector bugs are usually easier to diagnose with a real headed browser before fixing the headless path.
- If Flow auth is weird, delete `.sessions/` and reconnect cleanly.
- If the frontend looks wrong, check whether the server on `3000` is the current process.
- Use `ENABLE_DEBUG_DUMPS=1` only when needed because it can write sensitive page output to disk.

## Suggested Next Refactors

If someone continues this project, the highest-value cleanup would be:

1. split `server.js` into provider modules
2. isolate Flow selector logic into a dedicated file
3. add basic smoke tests around the API shape and frontend request wiring
4. add a lightweight health/version endpoint to catch stale server builds faster
5. add structured logging instead of ad hoc `console.log`

## Quick Start for a New Maintainer

If you only need to run it and understand the basics:

1. `npm install`
2. `node server.js`
3. open `http://127.0.0.1:3000`
4. for Grok:
   - paste cookies
   - prompt
   - generate
5. for Flow:
   - connect
   - sign in
   - save session
   - refresh models
   - generate

If Flow breaks, start by assuming a selector drift or session issue, not a frontend issue.
