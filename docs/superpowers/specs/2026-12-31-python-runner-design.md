# Local Python Runner Design (Step 3)

## Intent

Let each user run the current collaborative Python code in their own browser tab and see results in a local output panel. Python runs in a Web Worker through Pyodide so typing and collaboration stay responsive, and **Stop** can kill an infinite loop.

## Scope

- **Run** and **Stop** buttons plus an output panel showing stdout, stderr, syntax/runtime errors, and runner messages.
- Pyodide **314.0.8**, loaded in a **module worker** from the pinned jsDelivr CDN: `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs` via `import { loadPyodide }`. No `importScripts`.
- Vite `worker.format = 'es'`, and workers are created with `{ type: 'module' }`.
- Output messages are batched inside the worker and coalesced on the main thread; the panel keeps only the latest **1,000 lines**.
- Each run uses a fresh Python globals dictionary, so variables and functions do not leak between runs.
- `input()` is blocked with a clear `RuntimeError` message.
- Output state lives only in React; it is never written to Yjs.
- `README.md` with setup/run/build instructions and `.serena/` added to `.gitignore`.

## Non-goals

- No shared execution output, terminal stdin, package installation UI, backend execution, login, or database.
- No changes to `sync-server/` or the Yjs protocol.

## Approach

### Worker and execution (`client/src/python.worker.js`)

- Static ES import of `loadPyodide` from the pinned `pyodide.mjs`; call `loadPyodide({ indexURL: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/' })` once per worker.
- Configure `setStdout` and `setStderr` with `batched` handlers. Replace `builtins.input` with a function raising a friendly `RuntimeError`.
- On `{ type: 'run', runId, code }`:
  1. Send `{ type: 'started', runId }` after Pyodide is ready.
  2. Create a fresh Python dict via `pyodide.globals.get('dict')()` and `globals.set('__name__', '__main__')` (passing a JS object to `dict()` fails with a `JsProxy` iterable error).
  3. Call `pyodide.runPythonAsync(code, { globals, filename: 'main.py' })`.
  4. Destroy the globals proxy afterwards.
  5. Flush remaining output and send `{ type: 'done', runId }`; caught errors become an `stderr` line before `done`.
- Output queue: lines collect in an array. Flush when 500 lines accumulate (so a tight `while True: print(1)` still emits bounded batches), when at least 50 ms have passed since the last flush as new lines arrive, or on a trailing 50 ms timer. The elapsed-time check is synchronous because a CPU-bound Python loop blocks the worker's event loop and timers; the first line of each run flushes immediately. Flush remaining output before `done`.

### Main thread (`client/src/usePythonRunner.js`)

- Owns `workerRef`, `runIdRef`, `status` (`idle` | `loading` | `running`), displayed `lines`, and a pending line buffer.
- `run(code)` clears output, increments `runId`, creates a module worker if needed, and posts the run message. After a normal `done` the worker stays alive for faster reruns.
- Incoming batches append to a pending buffer capped at 1,000 lines and flush to React on a 50 ms timer; `done` flushes immediately and returns status to `idle`. Messages must match the current worker and `runId`.
- `stop()` terminates the worker immediately, invalidates the current `runId`, appends `Stopped.` after already-produced output, and sets status `idle`. The next `run()` lazily creates a fresh worker.
- Terminates the worker and clears timers on unmount. A worker `error` event or a failed worker construction/`postMessage` produces a visible stderr error, returns to `idle`, and clears the dead worker.

### UI (`App.jsx`, `PythonEditor.jsx`, `index.css`)

- `PythonEditor` uses `forwardRef` + `useImperativeHandle` to expose `getCode()` reading `viewRef.current.state.doc.toString()`. Collaboration behavior is unchanged.
- `App` renders a top toolbar (Run, Stop, status text), the editor in the middle, and an output panel below. Run is disabled while busy; Stop is disabled while idle.
- Output renders stdout neutrally, stderr/errors in red, and runner messages in amber. The panel caps at 1,000 lines and shows a "Showing last 1,000 lines" note when capped.

## Choices

- Pinned CDN runtime requires browser internet access, but adds no large vendored files.
- A worker is reused after normal completion and only replaced after Stop, a crash, or page unmount. A reused worker gives each run fresh top-level globals, but Python modules and interpreter state persist until Stop or a new worker.
- 500-line worker batches plus a 1,000-line pending buffer prevent an infinite print loop from flooding React while keeping Stop responsive.
- Verification uses a temporary scripted Playwright check against the sync server with both the Vite dev server and the production build served by `vite preview`.
