# codeNakama

A collaborative Python editor for a college mini project:

- **Accounts:** Flask API in `server/` with MySQL users, hashed passwords, and cookie sessions.
- **Client:** React + Vite + CodeMirror 6, with Python syntax highlighting.
- **Live sync:** Yjs shared text over a small WebSocket server (`sync-server/`), plus named coloured cursors and own-edits-only undo.
- **Run Python:** Pyodide **314.0.8** runs the current editor text inside a **module Web Worker** and shows output in a local panel.

The editor is only available after logging in. There is no room or file saving yet. Each room lives in the sync-server's memory, so restarting that server resets rooms to the starter snippet.

## Requirements

- Node.js **20.19+ or 22.12+** (Vite 8) and npm. Tested with Node 24.
- Python **3.11+** (tested with 3.14) and `venv`.
- MySQL **8.4** (tested with 8.4.9).
- A modern browser with Web Workers and WebAssembly.
- **Internet access in the browser:** Pyodide is loaded in the worker from the pinned jsDelivr CDN:
  `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs`.
  Nothing extra is installed for Pyodide.

## Install

Run each section below starting from the repository root.

### 1. Node packages

Install both Node apps once:

```bash
cd sync-server
npm install

cd ../client
npm install
```

### 2. Python virtual environment

```bash
cd server
python -m venv .venv
source .venv/Scripts/activate   # Windows Git Bash
# source .venv/bin/activate     # macOS/Linux
pip install -r requirements.txt
```

`server/.venv/` and `.env` are ignored by git. Requirements are pinned in `server/requirements.txt`, including Flask, Werkzeug, PyMySQL, python-dotenv, and cryptography. `cryptography` is included because PyMySQL needs it for MySQL 8.4's default `caching_sha2_password` login method.

### 3. MySQL database and app user

Start MySQL 8.4, then run `server/schema.sql` as a MySQL administrator. This creates the `code_editor` database and its `users` table:

```bash
mysql -u root -p < server/schema.sql
```

Create the `editor_app` user and give it only the privileges this step needs (`SELECT` and `INSERT` on `code_editor.*`). Run this as root, replacing the password with the one you will put in `server/.env`:

```sql
CREATE USER 'editor_app'@'localhost' IDENTIFIED BY 'your-database-password';
GRANT SELECT, INSERT ON code_editor.* TO 'editor_app'@'localhost';
FLUSH PRIVILEGES;
```

You can run those lines in `mysql -u root -p`, or use `ALTER USER` if the account already exists. Run `FLUSH PRIVILEGES;` after creating or changing the account (or restart MySQL) so MySQL's `caching_sha2_password` authentication uses the new credentials.

### 4. Environment file

```bash
cd server
cp .env.example .env
```

Fill in `server/.env`:

- `SECRET_KEY`: a random string of at least 32 characters. Generate one with:
  ```bash
  python -c "import secrets; print(secrets.token_hex(32))"
  ```
- `DB_PASSWORD`: the password from the `CREATE USER` step above.
- `DB_HOST=127.0.0.1`, `DB_PORT=3306`, `DB_USER=editor_app`, `DB_NAME=code_editor` are the local defaults.
- `SESSION_COOKIE_SECURE=1` when serving over HTTPS; keep `0` for local HTTP.

`server/.env` is local and ignored by git; only `server/.env.example` is committed. The app fails clearly at startup if a required setting is missing, `SECRET_KEY` is still the example placeholder or shorter than 32 characters, or `DB_PORT` is invalid.

## Run in development

You need MySQL running plus three terminals at the repository root.

**Terminal 1 — Flask API:**

```bash
cd server
source .venv/Scripts/activate   # Windows Git Bash
# source .venv/bin/activate     # macOS/Linux
python app.py
```

It listens only on `http://127.0.0.1:5000` with debug off by default. On Windows, `.venv/Scripts/python app.py` works without activating the venv. Set `FLASK_DEBUG=1` only if you want Flask's debug mode locally. Vite forwards `/api` to this address, so the browser only talks to the Vite origin and session cookies stay same-origin.

**Terminal 2 — sync server:**

```bash
cd sync-server
npm start
```

It prints `sync server running at ws://localhost:1234`. Use `HOST` and `PORT` environment variables to change the address.

**Terminal 3 — Vite dev server:**

```bash
cd client
npm run dev
```

Open <http://localhost:5173/?room=demo&name=Alice>. Register an account or log in; the editor appears after authentication. Open a second tab in the same browser to share the cookie and test collaboration, or register another account in another browser window.

- `?room=` picks the shared document. Missing means `main`.
- `?name=` picks the cursor label. Missing means a random `Guest NNNN`.
- `VITE_WS_URL` overrides the sync-server URL (default `ws://localhost:1234`).

Both tabs in the same room see the same code and each other's cursors. Different rooms stay separate.

## Accounts and sessions

- **Password hashing:** `POST /api/register` validates the username and password, then stores only `generate_password_hash(password, method='scrypt')` in `users.password_hash`. Werkzeug's scrypt hash includes a random salt per password. The plain password is never stored, logged, or returned. `POST /api/login` checks the typed password against the stored hash.
- **Validation:** usernames are 3-32 ASCII letters, numbers, or underscores (case-insensitive because of the MySQL collation). Passwords are 8-128 characters. Database errors return JSON instead of HTML, and request bodies are limited to 16 KB.
- **Parameterised SQL:** every query uses `%s` placeholders. Duplicate usernames are detected by catching MySQL's UNIQUE constraint error (`1062`), not by running a lookup first.
- **Session cookie:** after register or login, Flask signs a cookie containing only `{"user_id": <id>}` with `SECRET_KEY`. The cookie is `HttpOnly` (page JavaScript cannot read it), `SameSite=Lax`, and `Secure` only when `SESSION_COOKIE_SECURE=1`. The browser sends it automatically; `GET /api/me` verifies the signature and loads the user, and `POST /api/logout` clears it. The cookie is signed, not encrypted, so it never contains a password or hash.
- **Endpoints:** `POST /api/register`, `POST /api/login`, `POST /api/logout`, `GET /api/me`.

### Security notes for this step

- **The sync server is still open to anyone until Step 4c.** Accounts protect the React UI and `/api`, not `sync-server/`. Anyone who can reach `ws://localhost:1234` and knows or guesses a room name can connect, read, or edit that room. Do not expose the sync server publicly before Step 4c.
- **Logout cannot revoke a copied cookie.** The session cookie is stateless and signed. Logging out clears the cookie in the current browser, but a copy of the cookie remains valid until it expires or `SECRET_KEY` is changed. Revoking sessions server-side would require storing sessions in the database.

## Run and stop Python

- **Run** reads the current CodeMirror text and sends it to a Web Worker created with `{ type: 'module' }`.
- The first Run downloads Pyodide 314.0.8 from jsDelivr (a few seconds); later Runs reuse that worker.
- **Output** shows `print()` on stdout, `sys.stderr` writes in red, and syntax/runtime errors in red.
- **Stop** calls `worker.terminate()`, which kills even an infinite loop such as `while True: pass`. Already displayed output stays, `Stopped.` is appended, and the next Run starts a fresh worker. Logging out unmounts the workspace and also terminates the worker.
- Output is **batched**: the worker sends at most 500 lines per message, flushing immediately on a run's first line, when 50 ms have passed since the last flush as lines arrive, or on a trailing 50 ms timer. The elapsed-time check is synchronous because a CPU-bound Python loop blocks the worker's timers. The page updates in 50 ms chunks, keeps only the latest **1,000 lines**, and shows "Showing last 1,000 lines" once capped.
- Every Run uses **fresh Python globals**, so variables and functions from one Run are gone in the next. In a reused worker, imported modules and interpreter-level changes (such as monkeypatching a module) can persist until Stop or a new worker.
- `input()` is not supported in this worker demo; it raises a clear `RuntimeError` instead of waiting forever.
- Output belongs to the tab that ran the code. It is **never written to Yjs**, so other tabs do not see your output.

### How a run travels

1. **Run** in the logged-in `Workspace` (`App.jsx`) calls `PythonEditor`'s `getCode()` ref, which reads `viewRef.current.state.doc.toString()`.
2. `usePythonRunner.run(code)` sends `{ type: 'run', runId, code }` to `python.worker.js`.
3. The worker loads Pyodide once, sets batched stdout/stderr handlers, creates a fresh globals dict per Run, and calls `pyodide.runPythonAsync(code, { globals, filename: 'main.py' })`.
4. `print()`/stderr callbacks buffer lines in the worker; `postMessage({ type: 'output', runId, lines })` sends batches to the page.
5. The hook ignores messages from old `runId`s, keeps a 1,000-line pending buffer, updates React state in 50 ms chunks, and renders the output panel.
6. On Stop, the hook terminates the worker, invalidates the `runId`, and creates a new worker lazily on the next Run.

## Build and preview production

Keep MySQL, Flask, and the sync server running, then:

```bash
cd client
npm run build
npm run preview
```

Open <http://localhost:4173/?room=demo&name=Alice> (Vite preview's default port). The preview server also proxies `/api` to `http://127.0.0.1:5000`, so login works the same way as in development. The build uses `worker.format = 'es'` in `client/vite.config.js` so the Pyodide module import works in the production worker bundle. Output goes to `client/dist/`, which is ignored by git.

## Project structure

```text
client/
  src/App.jsx              session check, auth screen/workspace, toolbar, output panel
  src/AuthScreen.jsx       login/register form
  src/api.js               fetch helpers for /api/register, /api/login, /api/logout, /api/me
  src/PythonEditor.jsx     CodeMirror + Yjs sync, exposes getCode()
  src/usePythonRunner.js   worker lifecycle, run IDs, batched 1,000-line state
  src/python.worker.js     Pyodide module worker, stdout/stderr, fresh globals
  src/index.css            auth, toolbar, editor, output styling
  vite.config.js           React plugin, /api proxy (dev + preview), worker ESM
server/
  app.py                   Flask auth API, hashing, sessions, MySQL connection
  schema.sql               code_editor database and users table
  requirements.txt         pinned Python dependencies
  .env.example             local environment template
sync-server/
  src/server.js            Yjs WebSocket server + deterministic starter seed
docs/superpowers/          design notes and implementation checklists
```

## Current limitations

- Accounts exist, but there are no saved rooms or files yet.
- `sync-server` has no authentication until Step 4c, so it is open to anyone who can reach it.
- Session cookies are signed and stateless: logout does not revoke a copied cookie. There is no password reset, account editing, rate limiting, or server-side session store yet.
- Restarting `sync-server` clears rooms back to the starter code.
- No package installation UI (`pip`), files, or `input()`.
- The browser must be online to load Pyodide from the pinned CDN.
- If the browser blocks module workers (for example via a strict CSP), Run shows a "Could not start Python worker" error instead of hanging.
