# Client CodeMirror Editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Vite + React single page with a dark CodeMirror 6 Python editor in `client/`.

**Architecture:** `main.jsx` mounts `App`, `App` renders `PythonEditor`, and `PythonEditor` owns the CodeMirror `EditorView` lifecycle through `useEffect`. Minimal CSS makes the editor fill the viewport.

**Tech Stack:** React, Vite, plain JavaScript, CodeMirror 6 (`codemirror`, `@codemirror/lang-python`, `@codemirror/theme-one-dark`).

**Spec:** `docs/superpowers/specs/2026-12-30-client-codemirror-editor-design.md`

## Global Constraints

- Plain JavaScript only; no TypeScript.
- Use CodeMirror directly; do not add `@uiw/react-codemirror`.
- No syncing, login, backend, Pyodide, or extra visual styling.
- Include short comments in `PythonEditor.jsx`.
- `.gitignore` must exclude `node_modules` and `.env`.

## Review Focus

- React StrictMode mount/unmount/remount does not leave two editors in the page.
- The editor fills the viewport and scrolls when content grows.
- Python text is syntax-highlighted with the dark theme on first load.
- A production build succeeds with no unresolved imports.

---

### Task 1: Scaffold the client and ignore rules

**Files:**
- Create: `client/` via Vite React JavaScript template
- Create: `.gitignore`

**Interfaces:**
- Produces: a runnable Vite app; `npm run build` and `npm run dev` scripts.

- [x] Scaffold `client/` with `npm create vite@latest client -- --template react`.
- [x] Install dependencies and add `codemirror`, `@codemirror/lang-python`, `@codemirror/theme-one-dark`.
- [x] Remove template demo assets/files that are not part of the page (logos, default counter markup, default demo CSS, lint config if not needed).
- [x] Create root `.gitignore` with `node_modules/`, `dist/`, `.env`, `.env.*`, and `!.env.example`.

### Task 2: Build the single-page Python editor

**Files:**
- Create: `client/src/PythonEditor.jsx`
- Modify: `client/src/App.jsx`
- Modify: `client/src/main.jsx` (only if template imports removed CSS differently)
- Modify: `client/src/index.css`
- Modify: `client/index.html` (title and prevent a missing-favicon 404)

**Interfaces:**
- Consumes: CodeMirror packages from Task 1.
- Produces: default-exported `PythonEditor` React component rendered by `App`.

- [x] Implement `PythonEditor` with a `useRef` container, `useEffect`, `new EditorView({ doc, extensions: [basicSetup, python(), oneDark], parent })`, and `return () => view.destroy()`.
- [x] Add short comments explaining the container ref, effect, editor extensions, and cleanup.
- [x] Render `<PythonEditor />` from `App` with no extra UI.
- [x] Write minimal CSS so `html`, `body`, `#root`, and `.editor` fill the viewport and the editor scrolls internally.
- [x] Update `index.html` title to the project name.

### Task 3: Verify build and browser behavior

**Files:**
- No source changes unless verification finds a defect.

- [x] Run `npm run build` in `client/`; expect exit code 0.
- [x] Start the dev server and open the page in a browser.
- [x] Verify one dark editor is visible, Python keywords are highlighted, text can be typed, and the console has no errors.
- [x] Check the page on a smaller viewport to confirm scrolling/overflow stays inside the editor.
- [x] Report the verification output and explain every project file plus `useEffect`, `EditorView`, and the cleanup function.
