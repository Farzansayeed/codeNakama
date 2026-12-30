# Client CodeMirror Editor Design

## Intent

Create the first frontend slice of the collaborative code editor: a single React page with a dark Python editor. The project is also a learning exercise, so the code should be small and every line should be explainable.

## Scope

- `client/` scaffolded with Vite and React using plain JavaScript.
- One page showing a CodeMirror 6 editor configured for Python with the One Dark theme.
- Short explanatory comments in `PythonEditor.jsx`.
- A repository-root `.gitignore` covering dependencies, environment files, and build output.

## Non-goals

- No Yjs or WebSocket syncing.
- No login, backend, database, or Pyodide execution.
- No custom visual design, extra pages, or editor persistence.

## Approach

Use CodeMirror directly instead of a React wrapper. `PythonEditor.jsx` creates an `EditorView` inside a React `useEffect`, passes `basicSetup`, `python()`, and `oneDark` as extensions, and calls `view.destroy()` in the effect cleanup. This keeps the lifecycle visible and prevents duplicate editors under React StrictMode.

## Choices

- The editor starts with a short Python snippet so syntax highlighting is visible immediately.
- CSS is limited to making the editor fill the viewport.
- The root `.gitignore` applies to `client/` and any future backend directory.
- No automated test framework is added for this small UI scaffold; verification is a production build plus a browser check.
