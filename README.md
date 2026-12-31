# codeNakama

A collaborative Python editor for a college mini project:

- **Client:** React + Vite + CodeMirror 6, with Python syntax highlighting.
- **Live sync:** Yjs shared text over a small WebSocket server (`sync-server/`), plus named coloured cursors and own-edits-only undo.
- **Run Python:** Pyodide **314.0.8** runs the current editor text inside a **module Web Worker** and shows output in a local panel.

No login or database yet. Each room lives in the sync-server's memory, so restarting the server resets rooms to the starter snippet.

## Requirements

- Node.js **20.19+ or 22.12+** (Vite 8) and npm. Tested with Node 24.
- A modern browser with Web Workers and WebAssembly.
- **Internet access in the browser:** Pyodide is loaded in the worker from the pinned jsDelivr CDN:
  `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs`.
  Nothing extra is installed for Pyodide.

## Install

From the repository root, install both apps once:

```bash
cd sync-server
npm install

cd ../client
npm install
```

## Run in development

Open two terminals at the repository root.

**Terminal 1 — start the sync server:**

```bash
cd sync-server
npm start
```

It prints `sync server running at ws://localhost:1234`. Use `HOST` and `PORT` environment variables to change the address.

**Terminal 2 — start the Vite dev server:**

```bash
cd client
npm run dev
```

Open <http://localhost:5173/?room=demo&name=Alice>. Open a second tab or browser window at <http://localhost:5173/?room=demo&name=Bob>.

- `?room=` picks the shared document. Missing means `main`.
- `?name=` picks the cursor label. Missing means a random `Guest NNNN`.
- `VITE_WS_URL` overrides the sync-server URL (default `ws://localhost:1234`).

Both tabs in the same room see the same code and each other's cursors. Different rooms stay separate.

## Run and stop Python

- **Run** reads the current CodeMirror text and sends it to a Web Worker created with `{ type: 'module' }`.
- The first Run downloads Pyodide 314.0.8 from jsDelivr (a few seconds); later Runs reuse that worker.
- **Output** shows `print()` on stdout, `sys.stderr` writes in red, and syntax/runtime errors in red.
- **Stop** calls `worker.terminate()`, which kills even an infinite loop such as `while True: pass`. Already displayed output stays, `Stopped.` is appended, and the next Run starts a fresh worker.
- Output is **batched**: the worker sends at most 500 lines per message, flushing immediately on a run's first line, when 50 ms have passed since the last flush as lines arrive, or on a trailing 50 ms timer. The elapsed-time check is synchronous because a CPU-bound Python loop blocks the worker's timers. The page updates in 50 ms chunks, keeps only the latest **1,000 lines**, and shows "Showing last 1,000 lines" once capped.
- Every Run uses **fresh Python globals**, so variables and functions from one Run are gone in the next. In a reused worker, imported modules and interpreter-level changes (such as monkeypatching a module) can persist until Stop or a new worker.
- `input()` is not supported in this worker demo; it raises a clear `RuntimeError` instead of waiting forever.
- Output belongs to the tab that ran the code. It is **never written to Yjs**, so other tabs do not see your output.

### How a run travels

1. **Run** in `App.jsx` calls `PythonEditor`'s `getCode()` ref, which reads `viewRef.current.state.doc.toString()`.
2. `usePythonRunner.run(code)` sends `{ type: 'run', runId, code }` to `python.worker.js`.
3. The worker loads Pyodide once, sets batched stdout/stderr handlers, creates a fresh globals dict per Run, and calls `pyodide.runPythonAsync(code, { globals, filename: 'main.py' })`.
4. `print()`/stderr callbacks buffer lines in the worker; `postMessage({ type: 'output', runId, lines })` sends batches to the page.
5. The hook ignores messages from old `runId`s, keeps a 1,000-line pending buffer, updates React state in 50 ms chunks, and renders the output panel.
6. On Stop, the hook terminates the worker, invalidates the `runId`, and creates a new worker lazily on the next Run.

## Build and preview production

Keep the sync server running, then:

```bash
cd client
npm run build
npm run preview
```

Open <http://localhost:4173/?room=demo&name=Alice> (Vite preview's default port). The build uses `worker.format = 'es'` in `client/vite.config.js` so the Pyodide module import works in the production worker bundle. Output goes to `client/dist/`, which is ignored by git.

## Project structure

```text
client/
  src/App.jsx              toolbar, editor area, local output panel
  src/PythonEditor.jsx     CodeMirror + Yjs sync, exposes getCode()
  src/usePythonRunner.js   worker lifecycle, run IDs, batched 1,000-line state
  src/python.worker.js     Pyodide module worker, stdout/stderr, fresh globals
  src/index.css            app layout, toolbar, output styling
  vite.config.js           React plugin + worker.format = 'es'
sync-server/
  src/server.js            Yjs WebSocket server + deterministic starter seed
docs/superpowers/          design notes and implementation checklists
```

## Current limitations

- No login, database, saved rooms, or output sharing.
- Restarting `sync-server` clears rooms back to the starter code.
- No package installation UI (`pip`), files, or `input()`.
- The browser must be online to load Pyodide from the pinned CDN.
- If the browser blocks module workers (for example via a strict CSP), Run shows a "Could not start Python worker" error instead of hanging.
