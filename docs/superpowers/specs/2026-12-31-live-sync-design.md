# Live Sync Design (Step 2)

## Intent

Add real-time collaborative editing to the existing CodeMirror editor so two browser tabs in the same room share one Python document, see each other's named/coloured cursors, and can undo only their own edits. The code stays small and explainable because the project is also a learning exercise.

## Scope

- `sync-server/` with `@y/websocket-server` pinned to exactly `0.1.1`.
- Client sync using Yjs 13, `y-websocket`, and `y-codemirror.next` with the existing direct CodeMirror setup.
- Room name read from the `?room=` query parameter, defaulting to `main`.
- Starter Python snippet seeded once per room on the server.
- Remote cursors/selections labelled with a random `Guest NNNN` name (overridable with `?name=`) and a colour; one small CSS rule keeps the name labels visible instead of hover-only.
- Undo/redo limited to the current tab's own edits.

## Non-goals

- No login, database, persistence across server restarts, or Pyodide execution.
- No custom styling or extra pages.
- No React wrapper around CodeMirror.

## Approach

### Server

`sync-server/src/server.js` runs a plain HTTP server plus a `ws` WebSocket server and hands each connection to `setupWSConnection` from `@y/websocket-server/utils`.

`setContentInitializor` seeds each new room's document. To make seeding deterministic across server restarts, it creates a temporary `Y.Doc`, sets `clientID = 0`, inserts the starter code into its `'code'` `Y.Text`, encodes the update, and applies it to the room document with `Y.applyUpdate`. The initializer runs synchronously and returns `Promise.resolve()`.

Why: a tab left open during a server restart still holds the old seed in its local Yjs document. With random client IDs, the restarted server would create the starter text under a new client ID, and merging with the open tab would duplicate it. With a fixed `clientID = 0`, both seeds carry identical Yjs item IDs, so Yjs deduplicates them when the tab reconnects.

### Client

`PythonEditor.jsx` creates a `Y.Doc`, a `'code'` `Y.Text`, and a `WebsocketProvider` inside the existing `useEffect`. `disableBc: true` ensures updates travel through the server rather than the browser's cross-tab BroadcastChannel.

Awareness carries `{ name, color, colorLight }`. `yCollab(ytext, provider.awareness, { undoManager })` binds the shared text to CodeMirror and renders remote cursors. `Prec.highest(keymap.of(yUndoManagerKeymap))` routes undo/redo shortcuts to the `Y.UndoManager` instead of CodeMirror's built-in history.

Initialization is deferred by one `setTimeout(..., 0)` tick: React StrictMode runs setup → cleanup → setup in development, and the cleanup clears the first tick before it can open a WebSocket that would be immediately closed (which logs a browser warning). The cleanup also destroys the view, provider, undo manager, and Yjs document. The editor starts from `ytext.toString()` (empty until the server sync arrives).

`client/src/index.css` adds one override (`.editor .cm-ySelectionInfo { opacity: 1 !important; }`) because y-codemirror.next's built-in theme hides remote name labels until hover.

## Choices

- Query parameter rooms (`/?room=demo`) work with any static host or dev server.
- Server-side seeding avoids a client race where two tabs opening a new room simultaneously both insert starter code.
- `VITE_WS_URL` overrides the default `ws://localhost:1234`.
- `disableBc: true` keeps the explanation simple: every update goes tab → server → tab.
- No automated test framework is added; verification is a client production build plus scripted two-tab browser checks, including a server-restart reconnect. Browser WebSocket failure logs during the intentional server outage are expected; before and after the outage the console is clean.
