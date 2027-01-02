# codeNakama

A collaborative Python editor for a college mini project:

- **Accounts:** Flask API in `server/` with MySQL users, hashed passwords, and cookie sessions.
- **Rooms:** logged-in users create rooms, see rooms they own or joined, and join by link or room code.
- **Live sync:** Yjs shared text over a small WebSocket server (`sync-server/`), plus named coloured cursors and own-edits-only undo.
- **Persistence:** Yjs document state is saved to MySQL as a binary snapshot, so restarting the sync server keeps everyone's code.
- **Run Python:** Pyodide **314.0.8** runs the current editor text inside a **module Web Worker** and shows output in a local panel.

The editor is only available after logging in. Rooms live in the sync server's memory while someone is connected and are saved in MySQL with debounced writes.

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

`server/.venv/` and `.env` files are ignored by git. Requirements are pinned in `server/requirements.txt`, including Flask, Werkzeug, PyMySQL, DBUtils, python-dotenv, and cryptography. `DBUtils` provides the connection pool; `cryptography` is included because PyMySQL needs it for MySQL 8.4's default `caching_sha2_password` login method.

### 3. MySQL database and app user

Start MySQL 8.4. `server/schema.sql` contains only table definitions (`users`, `rooms`, `room_members`, `room_states`), so it can be applied to `code_editor` or to a separate test database.

For a brand-new database, create it as root:

```sql
CREATE DATABASE IF NOT EXISTS code_editor
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
```

Then apply the tables (from the repository root):

```bash
mysql -u root -p code_editor < server/schema.sql
```

If `code_editor` already exists with a `users` table, run only the `mysql -u root -p code_editor < server/schema.sql` line; the `CREATE TABLE IF NOT EXISTS` statements add the new tables without touching existing users.

Create the `editor_app` user and grant only what Flask and the sync server need (`SELECT`, `INSERT`, `UPDATE`; no `DELETE`). Run this as root, replacing the password with the one you will put in both `.env` files:

```sql
CREATE USER 'editor_app'@'localhost' IDENTIFIED BY 'your-database-password';
GRANT SELECT, INSERT, UPDATE ON code_editor.* TO 'editor_app'@'localhost';
FLUSH PRIVILEGES;
```

The sync server needs `UPDATE` for its `INSERT ... ON DUPLICATE KEY UPDATE` state upsert. The app never deletes rows; schema `ON DELETE CASCADE` rules are only for future administrative clean-up. You can run these lines in `mysql -u root -p`, or use `ALTER USER` if the account exists. Run `FLUSH PRIVILEGES;` after creating or changing the account (or restart MySQL) so MySQL's `caching_sha2_password` authentication uses the new credentials.

**Optional test database** for the API tests and load test (never use `code_editor` for either):

```sql
CREATE DATABASE IF NOT EXISTS code_editor_test
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT SELECT, INSERT, UPDATE ON code_editor_test.* TO 'editor_app'@'localhost';
FLUSH PRIVILEGES;
```

```bash
mysql -u root -p code_editor_test < server/schema.sql
```

### 4. Environment files

Flask (`server/.env`):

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
- `DB_POOL_SIZE=10`: Flask's PyMySQL connection pool size (1-100, default 10).
- `SESSION_COOKIE_SECURE=1` when serving over HTTPS; keep `0` for local HTTP.

Sync server (`sync-server/.env`):

```bash
cd sync-server
cp .env.example .env
```

Fill in the same DB settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME`, `DB_PASSWORD`) and `DB_POOL_SIZE=10` (its `mysql2` pool size, 1-100). `HOST=localhost` and `PORT=1234` set the WebSocket listen address; change them if another service uses port 1234. Environment variables override values from both `.env` files.

Both `.env` files are local and ignored by git; only the `.env.example` templates are committed. Flask fails clearly at startup if a required setting is missing or invalid. The sync server fails clearly at startup if a required DB setting or port/pool value is invalid.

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

It loads `sync-server/.env` and prints `sync server running at ws://localhost:1234`. Use `HOST` and `PORT` environment variables to change the address. Stop it with `Ctrl+C`; on SIGINT/SIGTERM it flushes pending room snapshots before exiting.

**Terminal 3 — Vite dev server:**

```bash
cd client
npm run dev
```

Open <http://localhost:5173/> and register or log in. After login you see the **Rooms** dashboard.

- Create a room with a name (1-80 characters). You become its owner, and the browser goes to `/?room=<publicId>`.
- **Copy link** copies `http://localhost:5173/?room=<publicId>`. Another logged-in user who opens that link automatically joins the room and goes straight to the editor. Users can also paste a room link or its 16-character code into **Join a room** on the dashboard.
- **← Rooms** returns to the dashboard, which lists rooms you own or joined, each with its owner and last-edited time (sorted newest first).
- The editor toolbar shows the room name, a save status (`Saving…`, `Saved`, `Save failed — retrying…`, or a reconnecting/connecting message when the socket is down), and **Log out**.
- Cursor labels show the logged-in username. `VITE_WS_URL` overrides the sync-server URL (default `ws://localhost:1234`).
- Unknown or malformed room codes are rejected (404 or 400 from Flask; unknown rooms also get a 404 on the WebSocket handshake), and the room screen shows the error with **Back to rooms**.

Two tabs or two users in the same room see the same code and each other's cursors. Different rooms stay separate. The first person to open a brand-new room loads the starter snippet; it is saved once, so reconnecting or restarting the sync server never duplicates it.

## Accounts, sessions, and rooms

- **Password hashing:** `POST /api/register` validates the username and password, then stores only `generate_password_hash(password, method='scrypt')` in `users.password_hash`. Werkzeug's scrypt hash includes a random salt per password. The plain password is never stored, logged, or returned. `POST /api/login` checks the typed password against the stored hash.
- **Validation:** usernames are 3-32 ASCII letters, numbers, or underscores (case-insensitive because of the MySQL collation). Passwords are 8-128 characters. Room names are trimmed and must be 1-80 characters. Request bodies are limited to 16 KB, and database errors return JSON instead of HTML.
- **Parameterised SQL:** every query uses `%s` placeholders. Duplicate usernames and memberships are detected by catching MySQL's UNIQUE constraint error (`1062`), not by running a lookup first.
- **Session cookie:** after register or login, Flask signs a cookie containing only `{"user_id": <id>}` with `SECRET_KEY`. The cookie is `HttpOnly` (page JavaScript cannot read it), `SameSite=Lax`, and `Secure` only when `SESSION_COOKIE_SECURE=1`. The browser sends it automatically; `GET /api/me` verifies the signature and loads the user, and `POST /api/logout` clears it. The cookie is signed, not encrypted, so it never contains a password or hash.
- **Connection pool:** Flask borrows one `PooledDB` connection per request through `flask.g` and returns it during request teardown (rolling back on errors). Requests beyond `DB_POOL_SIZE` wait instead of opening unbounded connections.
- **Room IDs:** `POST /api/rooms` generates a random 16-character URL-safe `public_id` (96 bits, `secrets.token_urlsafe(12)`, stored case-sensitively) and inserts the room plus the owner's membership in one transaction.
- **Membership:** `GET /api/rooms` returns only rooms where the user is a member, with owner username, `isOwner`, and `lastEdited = COALESCE(room_states.updated_at, rooms.created_at)`. `POST /api/rooms/join` looks up the room, inserts membership, and treats a duplicate-key error as success, so joining by link is idempotent. Unknown rooms return 404.
- **Who writes what:** Flask owns `users`, `rooms`, and `room_members` and never writes `room_states`. The sync server owns `room_states` (Yjs binary snapshots) and never changes room metadata.
- **Endpoints:** `POST /api/register`, `POST /api/login`, `POST /api/logout`, `GET /api/me`, `POST /api/rooms`, `GET /api/rooms`, `POST /api/rooms/join`.

### Security notes

- **The sync server is still open to anyone until Step 4c.** Accounts protect the React UI and `/api`, not `sync-server/`. Anyone who can reach `ws://localhost:1234` and knows a room's public ID can connect, read, or edit that room. Public IDs are unguessable, but they are not access control. Do not expose the sync server publicly before Step 4c.
- **Logout cannot revoke a copied cookie.** The session cookie is stateless and signed. Logging out clears the cookie in the current browser, but a copy of the cookie remains valid until it expires or `SECRET_KEY` is changed. Revoking sessions server-side would require storing sessions in the database.

## Persistence and save behaviour

- **Tables:** `rooms` (public ID, name, owner), `room_members` (membership), `room_states` (one `LONGBLOB` Yjs snapshot per room with `updated_at`).
- **Loading a room:** when no one is connected to a room, the sync server keeps it unloaded. The first WebSocket upgrade for a room reads `rooms` + `room_states` through the `mysql2` pool *before* the WebSocket handshake completes, deduplicating concurrent loads for the same room. The Yjs state is applied synchronously when the shared doc is created, so the first sync reply already contains the saved code. Unknown rooms are rejected with 404; database load errors are rejected with 503 and never seed over data.
- **Starter code only for new rooms:** if a room exists but has no `room_states` row, the sync server seeds the starter snippet using a deterministic Yjs client ID, marks it dirty, and saves it. Reconnects or restarts carrying old seed state deduplicate against that ID instead of duplicating text. A loaded state (even an empty document) is never seeded over.
- **Debounced snapshots:** edits are kept in memory. Each room's save coordinator starts a 1000 ms debounce timer (restarted by each edit) and a 5000 ms hard max timer, so continuous typing still saves at least every 5 seconds. It allows only one in-flight `INSERT ... ON DUPLICATE KEY UPDATE` per room and encodes the full document with `Y.encodeStateAsUpdate(doc)`. MySQL is never written per keystroke.
- **Save status:** the server publishes `saveStatus` through its Yjs awareness state (`saving`, `saved`, or `error`). Clients show `Saved` only after MySQL confirms the save and the document has no newer unsaved edits. Awareness states without cursor data are ignored by `y-codemirror.next`, so the status never appears as a cursor.
- **Failure and retry:** if a save fails, the snapshot stays in memory, the status shows `Save failed — retrying…`, and retries use exponential backoff from 1 s up to 30 s. If the last client leaves while MySQL is down, the in-memory snapshot is kept and served to the next reconnect instead of an older database copy; once MySQL is back, the retry persists it.
- **Unloading and shutdown:** when the last client disconnects, a dirty room's latest snapshot is saved and the shared doc is removed from memory. On SIGINT/SIGTERM the sync server stops accepting upgrades, terminates clients, captures any remaining dirty docs, flushes pending snapshots with bounded attempts, closes sockets, and closes the MySQL pool.
- **Health endpoint:** `GET http://localhost:1234/health` returns JSON metrics without touching MySQL: `ok`, `connections`, `docs`, `pendingRooms`, `dirtyDocs`, `updates`, `saves`, `saveErrors`.

## Scaling and load test

Target: **100 concurrent users across 20 rooms (5 users per room)** without writing MySQL per keystroke.

Run the load test against the separate test database. It refuses to run if `DB_NAME` is `code_editor` (case-insensitive), loads `sync-server/.env`, and lets environment variables override it:

```bash
cd sync-server
DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=editor_app \
DB_PASSWORD=your-database-password DB_NAME=code_editor_test \
npm run load-test
```

The script creates a fresh test user and 20 rooms with real `y-websocket` clients, then:

1. connects 100 clients across the 20 rooms and checks everyone loads the seeded starter code once;
2. sends 30 rounds of concurrent edits (3,000 edits, one per client per round, 200 ms apart);
3. checks every room converges on all 5 clients, `Saved` status is visible, saves are far fewer than updates, and `/health` reports zero save errors;
4. reads `room_states` back from MySQL, decodes each Yjs snapshot, and checks it matches the clients exactly;
5. disconnects everyone and checks docs, connections, and pending saves drop to zero;
6. reconnects one client to verify a room reloads from MySQL after unloading;
7. closes the server, starts a fresh server instance, and checks all 20 rooms restore from MySQL without duplicating the starter code or writing new saves.

Measured on this machine (Windows, Node 24, MySQL 8.4 test database on localhost):

- 100 clients, 20 rooms, 3,000 edits over ~6.1 s; all clients converged in ~121 ms after the last edit.
- 3,000 Yjs updates produced **60 saves** total (20 seed saves + 40 edit saves, 50 updates per save) with 0 save errors.
- All 20 snapshots matched client text; rooms unloaded after disconnect; a fresh server restored all 20 rooms with 0 writes.

### First bottleneck beyond 100 users, and the scaling path

1. **First bottleneck: the single sync-server process.** All room docs, update fan-out, Yjs encoding, and save timers run on one Node event loop and one CPU core, and the process is a single point of failure. Doc memory and snapshot encoding time grow with room count and document size.
2. **Next: MySQL writes and connections.** Every save rewrites the entire room snapshot (`LONGBLOB`) in one upsert on one primary, and each sync/API process holds its own connection pool. Larger documents increase write amplification and buffer pool pressure.
3. **Scaling path:** shard rooms across multiple sync-server instances (consistent hashing or room-to-instance routing) with shared Yjs state/pub-sub (for example Redis) so users of one room land on the same instance; replace full-snapshot saves with an append-only per-room update log plus periodic compaction and snapshotting; then scale Flask workers with read replicas for room lists, and add rate limiting and authentication (Step 4c) before exposing sync ports.

## Tests

- **Sync server persistence tests** (fake in-memory store, no MySQL needed):
  ```bash
  cd sync-server
  npm test
  ```
  Covers seed-once and restart dedupe, slow-load first connection, unknown room 404 and load-error 503 without seeding, debounce/max-delay bounds, failed-save retry and status, DB-down final save -> reconnect in-memory snapshot -> DB recovery, unload, shutdown flush, health metrics, and stale in-flight write ordering.
- **Flask room API tests** (require a separate MySQL test database; tests refuse to run unless `DB_NAME` ends with `_test`):
  ```bash
  cd server
  DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=editor_app \
  DB_PASSWORD=your-database-password DB_NAME=code_editor_test \
  .venv/Scripts/python -m unittest discover -s tests -v
  ```
  Use `.venv/bin/python` on macOS/Linux instead of `.venv/Scripts/python`. Covers auth requirements, create/list/join, idempotent and case-sensitive join, validation, hostile room-name handling, logout/login, `lastEdited` ordering from `room_states.updated_at`, and pool concurrency above `DB_POOL_SIZE`.
- **Client build:** `cd client && npm run build`.

## Run and stop Python

- **Run** reads the current CodeMirror text and sends it to a Web Worker created with `{ type: 'module' }`.
- The first Run downloads Pyodide 314.0.8 from jsDelivr (a few seconds); later Runs reuse that worker.
- **Output** shows `print()` on stdout, `sys.stderr` writes in red, and syntax/runtime errors in red.
- **Stop** calls `worker.terminate()`, which kills even an infinite loop such as `while True: pass`. Already displayed output stays, `Stopped.` is appended, and the next Run starts a fresh worker. Leaving the room or logging out unmounts the workspace and also terminates the worker.
- Output is **batched**: the worker sends at most 500 lines per message, flushing immediately on a run's first line, when 50 ms have passed since the last flush as lines arrive, or on a trailing 50 ms timer. The elapsed-time check is synchronous because a CPU-bound Python loop blocks the worker's timers. The page updates in 50 ms chunks, keeps only the latest **1,000 lines**, and shows "Showing last 1,000 lines" once capped.
- Every Run uses **fresh Python globals**, so variables and functions from one Run are gone in the next. In a reused worker, imported modules and interpreter-level changes (such as monkeypatching a module) can persist until Stop or a new worker.
- `input()` is not supported in this worker demo; it raises a clear `RuntimeError` instead of waiting forever.
- Output belongs to the tab that ran the code. It is **never written to Yjs**, so other tabs do not see your output.

## Build and preview production

Keep MySQL, Flask, and the sync server running, then:

```bash
cd client
npm run build
npm run preview
```

Open <http://localhost:4173/> (Vite preview's default port). The preview server also proxies `/api` to `http://127.0.0.1:5000`, so login and rooms work the same way as in development. `VITE_WS_URL` is baked in at build time (default `ws://localhost:1234`), so rebuild if the sync server URL changes. The build uses `worker.format = 'es'` in `client/vite.config.js` so the Pyodide module import works in the production worker bundle. Output goes to `client/dist/`, which is ignored by git.

## Project structure

```text
client/
  src/App.jsx              session check, rooms dashboard, room gate/workspace, toolbar, output panel
  src/AuthScreen.jsx       login/register form
  src/api.js               fetch helpers for auth and room endpoints
  src/PythonEditor.jsx     CodeMirror + Yjs sync + save status from awareness
  src/usePythonRunner.js   worker lifecycle, run IDs, batched 1,000-line state
  src/python.worker.js     Pyodide module worker, stdout/stderr, fresh globals
  src/index.css            auth, dashboard, toolbar, editor, output styling
  vite.config.js           React plugin, /api proxy (dev + preview), worker ESM
server/
  app.py                   Flask auth + room API, hashing, sessions, pooled MySQL
  schema.sql               users, rooms, room_members, room_states tables
  requirements.txt         pinned Python dependencies
  .env.example             Flask environment template
  tests/                   room API tests (need a *_test MySQL database)
sync-server/
  src/server.js            Yjs WebSocket server, MySQL store, save coordinator
  scripts/load-test.js     100-client/20-room load and persistence test
  test/                    node:test persistence suite (fake store)
  .env.example             sync-server environment template
docs/superpowers/          design notes and implementation checklists
```

## Current limitations

- `sync-server` has no authentication until Step 4c, so anyone who can reach it and knows a room's public ID can read or edit that room.
- Retry/pending snapshots are kept in memory only. If the sync server process is killed while MySQL is down (or fails its shutdown flush), the latest unsaved edits are lost.
- There is no room rename, delete, leave, or member-management UI. The app user has no `DELETE` grant.
- Only one sync-server instance is supported; there is no Redis/multi-instance sharing yet, and saves rewrite the full Yjs snapshot per room.
- Session cookies are signed and stateless: logout does not revoke a copied cookie. There is no password reset, account editing, or rate limiting.
- No package installation UI (`pip`), files, or `input()`.
- The browser must be online to load Pyodide from the pinned CDN.
- If the browser blocks module workers (for example via a strict CSP), Run shows a "Could not start Python worker" error instead of hanging.
