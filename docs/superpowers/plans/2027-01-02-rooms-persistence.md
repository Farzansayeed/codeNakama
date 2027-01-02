# Rooms and Persistence Implementation Plan (Step 4b)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add rooms, persistent Yjs state in MySQL, save status, and bounded-save scaling for 100 concurrent users across 20 rooms.

**Architecture:** Flask owns accounts and room metadata with a pooled PyMySQL connection; the sync server owns Yjs state with a `mysql2` pool, preloads state in the upgrade handler, applies it synchronously in `bindState`, and persists debounced full snapshots through a per-room coordinator that survives failures and reconnects. The React client adds a rooms dashboard, link join flow, and server awareness-driven save status.

**Tech Stack:** Python 3, Flask, PyMySQL, DBUtils, MySQL 8.4, Node 24, `ws`, `@y/websocket-server`, `mysql2`, Yjs, React 19, Vite 8.

**Spec:** `docs/superpowers/specs/2027-01-02-rooms-persistence-design.md`

## Global Constraints

- Parameterised SQL only; never interpolate values into SQL.
- Never write MySQL per keystroke; debounce 1000 ms with a 5000 ms hard max and one in-flight save per room.
- Seed starter code only for a room with no `room_states` row; never seed after a load error or over an existing state row.
- Load saved state before `wss.handleUpgrade`/`setupWSConnection`; `bindState` applies preloaded state synchronously.
- `writeState` never rejects; failed final saves stay in memory, retry with backoff, and serve reconnects ahead of an older DB copy.
- Save status uses server awareness field `saveStatus` (`saving`/`saved`/`error`); Saved only after commit.
- No sync-server auth yet (Step 4c).
- Load test must use a separate test database and refuse `code_editor`.
- Secrets stay in ignored `.env` files; commit messages have no AI branding/trailers.

## Review Focus

- First connection to an existing room with a slow DB waits for the load and receives the saved state on the first sync; no seed overwrite.
- New room seeds once and persists; restart/reconnect does not duplicate starter code.
- DB down -> last client leaves -> reconnect sees the latest in-memory state; DB back -> retry persists it and a later fresh load matches.
- Bursts of typing produce far fewer saves than updates; max delay bounds continuous typing.
- Last disconnect unloads room from memory; shutdown flushes dirty state.
- Room API enforces sessions, ownership/membership listing, idempotent join by link, and validation.

---

### Task 1: Schema, env templates, and docs skeleton

**Files:**
- Modify: `server/schema.sql`
- Modify: `server/.env.example`
- Modify: `server/requirements.txt`
- Create: `sync-server/.env.example`
- Create: `docs/superpowers/specs/2027-01-02-rooms-persistence-design.md`
- Create: `docs/superpowers/plans/2027-01-02-rooms-persistence.md`

- [x] Write design and plan docs.
- [x] Add `rooms`, `room_members`, `room_states` tables and indexes; make `schema.sql` tables-only.
- [x] Add `DB_POOL_SIZE=10` to `server/.env.example`; pin `DBUtils==3.2.1`.
- [x] Create `sync-server/.env.example` with DB settings, `DB_POOL_SIZE=10`, `HOST`, `PORT`.

### Task 2: Flask pool and room API

**Files:**
- Modify: `server/app.py`

**Interfaces:**
- `POST /api/rooms {name}` -> `201 { room }`
- `GET /api/rooms` -> `200 { rooms }`
- `POST /api/rooms/join {publicId}` -> `200 { room }`
- Pool settings: `DB_POOL_SIZE` (1-100, default 10).

- [x] Write failing API test script against a separate MySQL test database.
- [x] Replace per-request `pymysql.connect` with a `PooledDB` pool; borrow/return via `flask.g`.
- [x] Add auth helper and room endpoints (parameterised SQL, 1062 handling, idempotent join, 404 unknown, 401 logged out).
- [x] Run API tests; verify grants without `DELETE`; verify no Flask writes to `room_states`.

### Task 3: Sync server store and persistence coordinator

**Files:**
- Modify: `sync-server/src/server.js`
- Create: `sync-server/test/persistence.test.js`
- Modify: `sync-server/package.json` (`test` script)

- [x] Write failing `node:test` suite with a fake store covering seed/restart, slow load, load error, debounce/max, failure retry/status, final-save failure/reconnect/DB back, unload, shutdown flush, unknown room, health.
- [x] Implement `createSyncServer({ store, ...timings })` with upgrade preload, synchronous `bindState`, per-room coordinator, `writeState` never rejecting, unload, shutdown, `/health`.
- [x] Implement MySQL store with `mysql2/promise` pool and direct-run startup (`src/server.js`) loading `sync-server/.env`.
- [x] Run `npm test`; verify all edge cases.

### Task 4: React dashboard, link join, and save status

**Files:**
- Modify: `client/src/api.js`
- Modify: `client/src/App.jsx`
- Modify: `client/src/PythonEditor.jsx`
- Modify: `client/src/index.css`

- [x] Add room API helpers.
- [x] Add `RoomsDashboard`, room route handling, `RoomView` join gate, create/join forms, copy link, back to rooms.
- [x] Connect `PythonEditor` to room public ID and surface awareness/connection status.
- [x] Show Saving/Saved/error/reconnecting in toolbar; style dashboard.
- [x] `npm run build`.

### Task 5: Load test and Playwright E2E

**Files:**
- Create: `sync-server/scripts/load-test.js`
- Modify: `README.md`

- [x] Implement load test: refuse `code_editor`, seed test DB rows, 100 clients/20 rooms, edits, convergence, save-count bound, zero save errors, unload, restart persistence.
- [x] Run load test against temporary MySQL 8.4 test database; record measurements.
- [x] Run Playwright E2E in dev and preview: dashboard/create/share link/join/sync/save status/reload persistence/back/logout.
- [x] Update README with setup, root SQL (schema, grants, test DB), room workflow, env files, load test, scaling bottlenecks/path, limitations.
- [x] Final `npm test`, API tests, E2E, `npm run build`, `git diff --check`; commit with plain message.
