# Sync Server Authentication Design (Step 4c)

## Intent

Only logged-in members of a room may connect to that room on the sync server. Flask issues a short-lived, room-scoped, user-scoped signed token for a member. The sync server verifies the Origin header and token before doing anything for the room. Reconnecting after a token expires fetches a new token.

## Scope

- New shared secret `WS_TOKEN_SECRET` in both `server/.env` and `sync-server/.env` (at least 32 characters, example placeholder rejected). It is never sent to the client or exposed through a `VITE_*` variable.
- Flask adds `WS_TOKEN_SECRET` (required) and `WS_TOKEN_TTL_SECONDS` (optional, default 60, range 1-3600) config. The sync server requires `WS_TOKEN_SECRET` and `ALLOWED_ORIGINS` (comma-separated browser origins, no trailing slash).
- Flask adds `POST /api/rooms/ws-token` with body `{ "publicId": "..." }`. Only a logged-in member of an existing room gets a token:
  - not logged in -> `401`
  - malformed body or room code -> `400`
  - unknown room -> `404`
  - existing room but user is not a member -> `403`
  - member -> `200 { "token": "...", "expiresIn": <seconds> }`
- Token format: `base64url(payloadJSON) + "." + base64url(HMAC-SHA256(secret, payloadPart))`, no padding. Payload is compact JSON `{"sub": <user_id int>, "room": "<publicId>", "exp": <unix seconds int>}`. Implemented with Python stdlib (`hmac`, `hashlib`, `base64`, `json`, `time`) and Node `node:crypto`.
- Sync server checks on every WebSocket upgrade, before checking resident docs or loading from MySQL:
  1. Valid 16-character URL-safe room path; otherwise `404`.
  2. `Origin` header exactly matches an entry in `ALLOWED_ORIGINS`; missing or mismatched -> `403`.
  3. Token is present, has exactly two parts, signature is verified with `crypto.timingSafeEqual` over the HMAC digest, and only then is the payload parsed and checked for integer `sub > 0`, `room === path room`, and integer `exp > now`; missing/malformed/tampered/expired/wrong-room -> `401`.
- Rejected handshakes never call `store.loadState`, create docs, or seed starter code. Auth also applies to reconnects into an already-resident doc.
- Never log tokens or full connection URLs. Rejections are silent; error logs keep using only `docName`/error messages.
- Client reconnect:
  - `PythonEditor` creates the provider disconnected with y-websocket auto-reconnect disabled via `shouldReconnect`, then fetches a token and connects with `?token=...` in params.
  - On every `connection-close`, it marks `provider.shouldConnect = false` and schedules one reconnect; only one token fetch/connect may be in flight at a time. Reconnect backoff starts at 500 ms and caps at 5000 ms, resetting on sync.
  - Every reconnect attempt fetches a new token from Flask. Any token-request failure other than `401`, `403`, or `404` (network down, Flask restarting, `5xx`, etc.) keeps retrying with backoff. `401`/`403`/`404` stops retrying and shows a short toolbar message (`Session expired`, `No room access`, `Room not found`).
  - Leaving the room cancels pending timers and ignores any in-flight token result.
- Existing open sockets are not disconnected when their token expires; the token is checked only at handshake/reconnect.
- `/health` remains public and returns counts only; it does not load room data.
- Load test mints its own signed room tokens and sends an allowed Origin, using a random per-run secret, so its documented DB-only env command still works and auth is exercised at 100 clients/20 rooms.
- README: replace every `mysql ... < server/schema.sql` instruction (including prose references) with running `mysql -u root -p` and then `USE <database>; SOURCE server/schema.sql;` so it works in PowerShell. Document new env vars, token flow, endpoint, security notes, tests, and limitations.

## Non-goals

- No schema or grant changes; no new tables.
- No per-message authentication, token revocation list, refresh-while-connected, or kicking active sockets on expiry/logout.
- No auth for `/health`.
- Do not edit the user's local `.env` files; provide exact lines to add. Do not touch `code_editor` on the user's MySQL service; all database verification uses a temporary MySQL instance and `code_editor_test`.

## Choices

- Query parameter transport (`?token=...`) because browsers cannot set custom headers on WebSocket handshakes and `y-websocket` supports `params`.
- Stateless HMAC token instead of opaque DB tokens or JWT dependency: no migration, no extra lookup, simple stdlib verification on both servers.
- Default 60-second TTL with optional `WS_TOKEN_TTL_SECONDS` override so E2E can exercise expiry quickly.
- Handshake-only checks match the request for fresh tokens on reconnect and avoid cutting active editing sessions.

## Tests and verification

- Flask tests against temporary MySQL test DB: token issuance for owner/member, `401`/`400`/`404`/`403`, token payload/claims/signature, tampered token, expiry check with a short TTL; existing room API tests still pass.
- Sync-server tests with FakeStore: valid token + allowed Origin connects; missing/invalid signature, tampered payload, expired, wrong room, missing/bad Origin rejected with `401`/`403` and zero `loadState` calls; resident docs also reject bad credentials; logger capture contains no token or connection URL.
- Load test: 100 clients, 20 rooms, signed tokens + Origin, same persistence/save/convergence/restart checks.
- Client build; Playwright E2E through Vite dev and preview (alternate ports if needed): normal room flow with tokens, non-member token request `403`, token expiry + sync-server restart causes a fresh `/api/rooms/ws-token` request and reconnect with code preserved.
- README has no `mysql ... < server/schema.sql`; `git diff --check`; clean commit with plain message.
