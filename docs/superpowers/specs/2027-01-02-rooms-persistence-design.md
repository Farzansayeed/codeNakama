# Rooms and Persistence Design (Step 4b)

## Intent

Let logged-in users create rooms, see the rooms they own or joined, and join rooms from a link. Room metadata and the Yjs document state are stored in MySQL so restarting the sync server does not lose code or duplicate starter code. Target 100 concurrent users across 20 rooms without writing to MySQL on every keystroke.

## Scope

- `rooms`, `room_members`, and `room_states` tables in `server/schema.sql`; `room_states.state` is a binary Yjs snapshot (`LONGBLOB`).
- Flask room API (session required): `POST /api/rooms`, `GET /api/rooms`, `POST /api/rooms/join`.
- Flask database connections come from a `DBUtils.PooledDB` pool (`DB_POOL_SIZE`, default 10) borrowed through `flask.g` and returned on teardown.
- React dashboard after login: create a room, see owned/joined rooms with owner and last-edited time, open a room, join with a room link or code, log out.
- Room URLs are `/?room=<publicId>`. Logged-in users visiting a room link automatically join (idempotent) and open the editor.
- Sync server keeps being the only writer of Yjs state. It uses a `mysql2` pool (`DB_POOL_SIZE`, default 10), loads saved state in the WebSocket upgrade handler before `wss.handleUpgrade`/`setupWSConnection`, and applies it synchronously in `bindState`.
- Starter code is seeded only when a room exists and has no `room_states` row. The seed uses the deterministic `clientID = 0` doc so reconnects with old seed state deduplicate. A loaded state (even an empty document) is never seeded over, and load errors never seed or overwrite.
- Saves: debounce 1000 ms, hard max delay 5000 ms; one in-flight write per room; full snapshot `Y.encodeStateAsUpdate(doc)` stored with one upsert into `room_states`.
- Save status is shared through the server's Yjs awareness state field `saveStatus`: `saving`, `saved`, or `error`. The client shows Saving, Saved, or a failure/retry message; Saved appears only after a successful commit.
- `writeState` never rejects. A failed final save keeps the latest snapshot in memory, retries with backoff, and serves that snapshot to reconnects instead of an older database copy.
- Last disconnect saves and unloads the room from memory; shutdown flushes dirty residents and pending snapshots, stops timers, closes sockets, and ends the pool.
- `/health` returns JSON metrics (`connections`, `docs`, `pendingRooms`, `updates`, `saves`, `saveErrors`) for the load test.
- Indexes: unique `rooms.public_id`, `rooms.owner_id`, `room_members` PK `(room_id, user_id)`, secondary `(user_id, room_id)`, `room_states` PK/FK `room_id`.
- Load-test script `sync-server/scripts/load-test.js` runs 100 WebSocket clients across 20 temporary rooms and refuses any database named `code_editor`.
- README setup, root SQL for schema/grants/test database, `.env.example` files, and scaling notes.

## Non-goals

- No sync-server authentication yet (Step 4c). Anyone who can reach the WebSocket port and knows a room's public ID can connect, read, and edit it. Do not expose the sync server publicly.
- No room rename/delete or member management UI, no Redis, no multi-instance sync sharing, no incremental update log.
- No retry UI or offline editing guarantees beyond the server's retry loop and status field.
- No changes to Pyodide/Python runner behaviour.

## Approach

### Database (`server/schema.sql`)

`schema.sql` now contains only table definitions so the same file can be applied to `code_editor` and to a separate test database after selecting it with `mysql ... <database> < server/schema.sql`.

- `rooms`: `id BIGINT UNSIGNED AUTO_INCREMENT PK`, `public_id VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE`, `name VARCHAR(80) NOT NULL`, `owner_id BIGINT UNSIGNED NOT NULL`, `created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`; key `idx_rooms_owner_id (owner_id)`; FK owner -> `users(id)` ON DELETE CASCADE.
- `room_members`: `room_id`, `user_id`, `joined_at`; PK `(room_id, user_id)`; key `idx_room_members_user (user_id, room_id)`; FKs to `rooms` and `users` ON DELETE CASCADE.
- `room_states`: `room_id` PK/FK -> `rooms(id)` ON DELETE CASCADE, `state LONGBLOB NOT NULL`, `updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`.
- Public IDs are `secrets.token_urlsafe(12)` (16 URL-safe characters, 96 bits).
- Last edited is `COALESCE(room_states.updated_at, rooms.created_at)`.

### Flask (`server/app.py`)

- Config adds `DB_POOL_SIZE` (integer 1-100, default 10) and builds a `PooledDB` around PyMySQL (`DictCursor`, `utf8mb4`, `ping=1`, `blocking=True`). `get_db()` borrows one connection per request into `flask.g.db`; teardown rolls back on error and returns it to the pool. Pool connections are created lazily.
- Auth helper reads `session['user_id']`, loads the user, clears the session if the user is gone, and returns `401` JSON otherwise.
- `POST /api/rooms {name}`: trim, require 1-80 characters; insert room and owner membership in one transaction; retry public-ID collisions (unique error 1062) a few times; return `201 { room }` with `publicId`, `name`, `ownerId`, `ownerUsername`, `isOwner: true`, `createdAt`.
- `GET /api/rooms`: join `room_members`, `rooms`, `users`, left join `room_states`; return rooms for the user ordered by `lastEdited DESC, id DESC` with owner username and `isOwner`.
- `POST /api/rooms/join {publicId}`: validate non-empty 16-character URL-safe public ID; lookup by case-sensitive `public_id`; `404` if missing; insert membership and treat duplicate-key 1062 as success so joining is idempotent; return `200 { room }`.
- All SQL is parameterised. Flask never writes `room_states`.

### Sync server (`sync-server/src/server.js`)

Module exports `createSyncServer(options)` and starts only when run directly. Options: `store`, timing values, logger.

Store interface: `loadState(publicId)` resolves `null` for an unknown room, `{ roomId, state: Buffer|null }` for a known room with or without a saved row; `saveState(roomId, state)` upserts `room_states`; `close()` ends the pool. MySQL store uses `mysql2/promise` pool and parameterised queries. Unknown room -> upgrade rejected with 404; load error -> 503, and no doc is created/seeded.

- **Upgrade preload:** Parse the path as the public ID (16 URL-safe chars required). If the doc is resident, upgrade directly. If a pending in-memory snapshot exists for the room, use it. Otherwise call the store once per room (deduping concurrent loads), then place `{ roomId, state }` in a `preloaded` map before `wss.handleUpgrade` and `setupWSConnection`. `bindState(docName, doc)` consumes that entry synchronously, applies `Y.applyUpdate(doc, state)` (or the deterministic seed when `state === null`), then attaches the update listener. Because `setupWSConnection` sends sync step 1 immediately after `getYDoc`, the first sync reply already includes the saved state; a slow database delays the upgrade completion, not the data.
- **Persistence coordinator per room:** `pending` holds the latest unpersisted snapshot (also the reconnect fallback), `writing` allows one in-flight write, `retryTimer` schedules backoff retries, waiters resolve after the first attempt covering their snapshot. All saves for a room flow through the coordinator in order. On success, `pending` clears only if it is still the same snapshot; on failure, `pending` stays and retries with exponential backoff (base 1000 ms, max 30000 ms; configurable for tests). A newer snapshot queued during an in-flight write is saved next.
- **Saving resident docs:** On a Yjs update after bind, mark dirty, increment version, set awareness `saveStatus = 'saving'`, restart the debounce timer (1000 ms) and start the hard max timer (5000 ms) once. When either fires, snapshot the doc and queue a save. A successful save marks `saved` only if the doc's current version matches the saved snapshot and no newer pending snapshot exists; otherwise it stays saving and the remaining timer/save finishes. A failed save sets `error` and leaves the doc dirty; the coordinator retries.
- **New/empty rooms:** `bindState` applies the deterministic seed to the doc when the room has no state row, marks it dirty/saving, and schedules a save. Seeded state persists without an edit within the normal debounce.
- **Last disconnect / `writeState`:** The library calls `writeState(docName, doc)` and deletes the docs entry immediately. If the doc is clean and no pending snapshot exists, `writeState` resolves without writing. Otherwise it snapshots the doc synchronously, stores it as `pending` (making it available to reconnects even if the DB is down), triggers the first write attempt, and resolves when that attempt completes (success or failure). It never rejects. After failure the coordinator keeps retrying. A reconnect while a snapshot is pending builds the new doc from that snapshot (never the stale DB copy) and marks it unpersisted so it saves again until confirmed. A successful in-flight write only clears `pending` when it still matches; stale writes can never erase a newer snapshot.
- **Shutdown:** Stop accepting upgrades (503), terminate clients, let close handlers queue final snapshots, clear debounce/max/retry timers, attempt each pending snapshot once (with a bounded loop), close the HTTP/WS servers and store pool. `close()` exposes the same path for tests.
- **Health:** `GET /health` returns the JSON metrics above without touching the database.
- **Awareness status:** `doc.awareness.setLocalStateField('saveStatus', ...)` on the server's local awareness state; no custom WebSocket protocol. `y-codemirror.next` ignores states without cursor data.

### Client

- `client/src/api.js` adds `listRooms()`, `createRoom(name)`, `joinRoom(publicId)`.
- `App.jsx` reads `?room=` into route state and listens to `popstate`; navigation uses `history.pushState`. After login:
  - No room param: `RoomsDashboard` lists rooms, has a create form and a join-with-link/code form, and a Log out control. Creating or joining navigates to `/?room=<publicId>`.
  - Room param: `RoomView` calls `joinRoom(publicId)` (idempotent). While pending it shows a joining state; on 404/error it shows the error with a Back to rooms button; on success it mounts `Workspace` keyed by room/user so the editor and Python worker start fresh per room.
- `PythonEditor.jsx` accepts `roomId`, `cursorName` (username or `?name=`), `onStatus`. It connects `WebsocketProvider` to `roomId`, sets the user colour/label as before. It listens to provider status and awareness changes and reports `{ connected, saveStatus }` by finding the server awareness state containing `saveStatus`. The save-status awareness state has no `cursor`, so remote cursor rendering ignores it.
- `Workspace` toolbar adds "← Rooms", room name, copy-link button, and the save status: `Saving…`, `Saved`, `Save failed — retrying…`, or reconnect text when the socket is down.
- `index.css` styles the dashboard, room list, forms, toolbar room controls, and save status variants using the existing dark palette.

### Load test and scaling

`sync-server/scripts/load-test.js` loads `sync-server/.env` (env overrides), refuses `DB_NAME === 'code_editor'`, creates a dedicated test user/rooms in the test database, starts or connects to the sync server, opens 100 `y-websocket` clients across 20 rooms (5 per room), edits concurrently, and checks:

- all clients connect and converge;
- edit updates coalesce into far fewer saves than updates (debounce/max);
- disconnect unloads all docs;
- closing the sync server flushes dirty docs; a fresh server instance restores the code without duplicating it;
- reloading the room in one client gets the persisted code;
- `/health` reports zero save errors and bounded saves.

Scaling notes: beyond 100 users the first bottleneck is the single sync-server process (one event loop/CPU, per-room doc memory, no high availability); next is full-snapshot upserts on one MySQL primary and connection growth. Scale with room-sharded sync instances plus shared Yjs state (Redis), incremental update logs with periodic compaction, then Flask workers/read replicas.

## Choices

- State is a full Yjs update blob (not a text field) so undo/cursors/merges survive restarts and Yjs deduplicates concurrent edits.
- `writeState` resolving after the first failed attempt lets the library destroy the in-memory doc while the coordinator keeps the snapshot for retries/reconnects.
- The sync server rejects unknown rooms before handshake, avoiding accidental room creation through typos while keeping pre-4c access control limited to unguessable public IDs.
- Schema is tables-only so it can be applied to both `code_editor` and the separate test database without duplicating DDL.

## Tests and verification

- Sync-server `node:test` suite with an in-memory fake store: seed-once and restart dedupe, slow-load first connection, DB-load error does not seed, debounce/max-delay bounds, failed save retries and never shows saved, DB-down final save -> rejoin serves latest memory state -> DB back persists it, unload on last disconnect, shutdown flush, unknown room 404, health metrics.
- Flask API tests against a temporary MySQL 8.4 test database with pooled `editor_app` grants (`SELECT, INSERT, UPDATE`, no `DELETE`): auth requirements, create/list/join, idempotent join, unknown/foreign room, validation, parameterised names, membership visibility across two users.
- Load test run against the separate test database (never `code_editor`), measured results recorded in README.
- Playwright E2E through Vite dev and preview: register/login -> dashboard -> create room -> room link join from second account -> presence/sync -> Saving/Saved status -> reload restores code -> back to dashboard -> logout.
- `npm run build`, `git diff --check`, clean commit with a plain message.
