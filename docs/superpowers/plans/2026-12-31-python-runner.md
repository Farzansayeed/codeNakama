# Local Python Runner Implementation Plan (Step 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the current editor code in a fresh Pyodide environment inside a module Web Worker, stream batched output into a local 1,000-line panel, and let Stop kill infinite loops.

**Architecture:** A module worker imports pinned Pyodide 314.0.8 from jsDelivr, buffers output lines, and executes each run in fresh globals. A React hook manages the worker lifecycle, batched state updates, and the 1,000-line cap. `App` wires the editor's `getCode()` ref to Run/Stop and renders the output panel.

**Tech Stack:** React 19, Vite 8 (`worker.format: 'es'`), plain JavaScript, CodeMirror 6, Yjs, Pyodide 314.0.8.

**Spec:** `docs/superpowers/specs/2026-12-31-python-runner-design.md`

## Global Constraints

- Plain JavaScript only; keep the existing direct CodeMirror setup.
- Pin Pyodide to `314.0.8` at `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/`.
- Module worker only: `new Worker(new URL('./python.worker.js', import.meta.url), { type: 'module' })`; load `pyodide.mjs` with `import`; Vite `worker.format = 'es'`.
- Cap visible output at 1,000 lines; batch worker output; fresh globals for every run.
- Output is never shared through Yjs.
- No AI trailers in commit messages.

## Review Focus

- `while True: print(1)` keeps the page responsive, the output panel stays at or below 1,000 lines, and Stop quickly returns the runner to idle.
- The next Run after Stop starts a fresh worker and succeeds.
- Variables/functions from run 1 raise `NameError` in run 2 while builtins still work.
- `input()` fails immediately with the clear unsupported message instead of hanging.
- Running the same checks under both `npm run dev` and `npm run preview` (after `npm run build`) passes, and two tabs keep separate output while code stays synced.

---

### Task 1: Module worker runtime and batched protocol

**Files:**
- Create: `client/src/python.worker.js`
- Modify: `client/vite.config.js`

**Interfaces:**
- Consumes: `{ type: 'run', runId, code }`.
- Produces: `{ type: 'started', runId }`, `{ type: 'output', runId, lines: [{ stream, text }] }`, `{ type: 'done', runId }`.

- [x] Import `loadPyodide` from `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs`; load with the same pinned `indexURL`.
- [x] Set `worker.format = 'es'` in `vite.config.js`.
- [x] Configure batched stdout/stderr handlers, a 50 ms flush timer, a synchronous elapsed-time flush (for CPU-blocked workers), and a 500-line batch threshold; always flush before `done`.
- [x] Replace `builtins.input` once with a friendly `RuntimeError`.
- [x] Run each program with fresh globals via `dict()` + `globals.set('__name__', '__main__')`, `runPythonAsync(code, { globals, filename: 'main.py' })`, and destroy globals in `finally`.
- [x] Catch errors into stderr output and always send `done`.

### Task 2: Runner hook, editor ref, Run/Stop UI, and output cap

**Files:**
- Create: `client/src/usePythonRunner.js`
- Modify: `client/src/PythonEditor.jsx`
- Modify: `client/src/App.jsx`
- Modify: `client/src/index.css`

**Interfaces:**
- `PythonEditor` ref exposes `getCode(): string`.
- `usePythonRunner()` returns `{ status, lines, run(code), stop() }`.

- [x] Implement `usePythonRunner` with module worker creation, run-id matching, 50 ms/1,000-line pending buffer, immediate flush on `done`/`stop`, worker error handling, and unmount cleanup.
- [x] Wrap `PythonEditor` in `forwardRef`, store the CodeMirror view in a ref, and expose `getCode()` through `useImperativeHandle` without changing collaboration behavior.
- [x] Add toolbar (Run, Stop, status), editor area, and output panel in `App.jsx`; clear output on Run; append `Stopped.` on Stop.
- [x] Style the app layout, buttons, status, and stdout/stderr/system output; keep editor scroll inside its own area.

### Task 3: README and `.gitignore`

**Files:**
- Create: `README.md`
- Modify: `.gitignore`

- [x] Document prerequisites, install, starting `sync-server` and `client`, room/name URL examples, two-tab collaboration, Run/Stop behavior, batching/1,000-line cap, fresh globals, `input()` limitation, Pyodide CDN internet requirement, and production build/preview.
- [x] Add `.serena/` to `.gitignore`.

### Task 4: Verify dev and production builds

**Files:**
- No source changes unless verification finds a defect.

- [x] Run `npm run build` in `client/` and expect exit code 0.
- [x] Run scripted browser checks against `npm run dev` + sync-server covering: print output, stderr, runtime error, syntax error, Stop on infinite loop, fresh worker on next Run, fresh globals (`x = 41` then `print(x)` fails, builtins still work), `input()` message, 1,000-line cap and responsiveness during `while True: print(1)`, per-tab output isolation with shared code sync, one worker lifecycle, and a clean console.
- [x] Repeat the checks against `npm run preview` serving the production build from `npm run build`; confirm output, failures, Stop/fresh-worker, fresh globals, cap, `input()`, local-only output, and clean console.
- [x] Confirm the committed diff excludes `.serena/` and `client/dist/`; commit locally with a plain message (no AI trailers).

## Verification results

- Independent diff review found one important issue (output under 500 lines before a CPU-blocking loop stayed buffered until the run ended because worker timers were blocked) and minor hardening items; all were addressed and the blocking-output case is covered by browser checks.
- `cd client && npm run build`: exit code 0 (only the existing >500 kB chunk advisory); worker asset is emitted as an ES module with the pinned `pyodide.mjs` import.
- Temporary Playwright suite against `sync-server` + `npm run dev`: 39/39 checks passed. Module worker created only on first Run; normal runs reused it; output before a CPU-busy loop appeared in under 1.5 s and Stop kept what was shown; `while True: print(1)` batched at up to 500 lines per message, DOM reads took a few ms, the panel held 1,000 lines, and Stop returned to Ready in under 300 ms; next Run created a fresh module worker; a blocked worker shows an error and returns to idle.
- Same suite against `sync-server` + `npm run preview` after the final `npm run build`: 39/39 checks passed. Fresh globals raised `NameError`, builtins worked, `input()` failed promptly, and two tabs kept separate output while code stayed synced.
- Visual check at 1280×800: toolbar, editor, and 1,000-line-capped output panel render correctly.
