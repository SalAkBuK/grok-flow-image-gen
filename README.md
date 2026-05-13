# Grok + Flow Image Console

Local image-generation console for two browser-driven providers:

- `Grok` via exported session cookies
- `Google Flow` via one-time local Google sign-in and saved session reuse

This is a local automation tool built with Node.js, Express, and Playwright. It drives the real Grok and Flow web UIs. It is not an official API integration.

## What It Can Do

- Generate images with Grok from pasted cookie JSON
- Connect to Google Flow once in Chrome and reuse that session headlessly
- Choose Flow model, aspect, and version count
- Return one or more generated images in a gallery
- Download images individually

## Project Layout

- [server.js](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/server.js): backend and all provider automation
- [public/index.html](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/index.html): UI shell
- [public/script.js](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/script.js): frontend logic
- [public/style.css](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/public/style.css): styling
- [HANDOVER.md](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/HANDOVER.md): maintainer notes, risks, and QA checklist

## Requirements

- Windows
- Node.js
- Google Chrome
- Network access to `grok.com` and `flow.google`

## Install

```powershell
npm install
```

## Run

```powershell
node server.js
```

Open:

```text
http://127.0.0.1:3000
```

If port `3000` is already in use:

```powershell
$env:PORT='3100'
node server.js
```

## How To Use

### Grok

1. Export your Grok/X cookies from a logged-in browser session.
2. Open the app.
3. Leave provider set to `Grok`.
4. Paste the cookie JSON array.
5. Enter a prompt.
6. Choose an aspect ratio.
7. Click `Generate With Grok`.

Notes:

- Grok cookies are used per request.
- The frontend does not persist those cookies in local storage.

### Google Flow

1. Switch provider to `Google Flow`.
2. Click `Open Flow Sign-In`.
3. Sign into Google in the Chrome window that opens.
4. Open a Flow project manually if needed.
5. Click `Check Status`.
6. Click `Save Session`.
7. Click `Refresh Models`.
8. Choose model, aspect, and version count if you want to override the current project settings.
9. Enter a prompt.
10. Click `Generate With Flow`.

Notes:

- Login is headed on purpose because Google sign-in may reject automated login browsers.
- After `Save Session`, later Flow generations run headlessly until the saved session expires.

## Environment Variables

- `PORT`: server port, default `3000`
- `FLOW_URL`: default `https://flow.google/`
- `ENABLE_DEBUG_DUMPS`: set to `1` to write debug HTML/screenshots on failures
- `FLOW_REMOTE_DEBUG_PORT`: Chrome remote-debugging port, default `9222`
- `FLOW_RESULT_SETTLE_MS`: extra wait before Flow capture, default `35000`
- `CHROME_PATH`: optional explicit Chrome executable path

## Local Session Files

Flow session artifacts are stored under `.sessions/` and are ignored by git.

Important files:

- `.sessions/flow-storage-state.json`
- `.sessions/flow-last-url.txt`

`Clear Session` removes the saved Flow state and forces a new login flow.

## Troubleshooting

### `Unexpected token '<'` or HTML instead of JSON

You are probably talking to an old Node server on the same port. Stop the stale process, restart `node server.js`, and reload the page.

### Flow says not connected

Run the Flow auth sequence again:

1. `Open Flow Sign-In`
2. sign in
3. `Check Status`
4. `Save Session`

### Google says the browser or app is not secure

Use the built-in `Open Flow Sign-In` flow. It launches real Chrome with remote debugging instead of using an automated login browser.

### Flow generation breaks after it used to work

The likely causes are:

- Google session expired
- Flow UI changed
- saved project URL is stale

First try:

1. `Clear Session`
2. reconnect Flow
3. reopen the desired project
4. `Save Session`

If needed, enable:

```powershell
$env:ENABLE_DEBUG_DUMPS='1'
node server.js
```

## Important Caveats

- This project is UI automation, so upstream Grok or Flow UI changes can break it.
- There is no automated test suite right now.
- The backend is mostly centralized in one file, so changes in `server.js` have broad impact.

## Maintainer Notes

If you are handing this project to someone else or need the deeper technical background, read [HANDOVER.md](/c:/Users/saleh/.gemini/antigravity/scratch/grok-image-gen/HANDOVER.md).
