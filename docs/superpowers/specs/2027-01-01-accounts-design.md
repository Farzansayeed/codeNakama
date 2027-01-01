# Accounts Design (Step 4a)

## Intent

Add real user accounts to codeNakama so the editor is only available after logging in. A small Flask API stores users in MySQL, and a Vite proxy keeps `/api` requests same-origin so session cookies work in both development and preview.

## Scope

- Flask backend in `server/` with `POST /api/register`, `POST /api/login`, `POST /api/logout`, and `GET /api/me`.
- MySQL database `code_editor`, application user `editor_app`, and a `users` table created by `server/schema.sql`.
- Password hashing with Werkzeug scrypt and a random salt per password; plain-text passwords are never stored, logged, or returned.
- Parameterised SQL queries everywhere. Duplicate usernames are detected by catching MySQL's UNIQUE constraint error (1062), not by querying first.
- Validation: usernames are 3-32 ASCII letters, numbers, or underscores; passwords are 8-128 characters.
- Settings from `server/.env` (`SECRET_KEY`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME`, `DB_PASSWORD`); `server/.env.example` is committed and `.env` is ignored.
- Pinned Python dependencies in `server/requirements.txt`, including `cryptography` for MySQL 8.4 `caching_sha2_password`; installed into an ignored `server/.venv/`.
- Flask runs on `127.0.0.1:5000` with debug off by default.
- Session cookie: `HttpOnly`, `SameSite=Lax`, `Secure` only when `SESSION_COOKIE_SECURE=1`. The cookie contains only the user id inside a signed value.
- React login/register screen shown while logged out; logged-in workspace shows the username and a Logout button. The editor, runner, and collaboration code only mount after login.
- Vite dev and preview servers proxy `/api` to `http://127.0.0.1:5000`.
- README setup instructions, including the open sync server until Step 4c and the copied-cookie logout limitation.

## Non-goals

- No rooms, saved files, account editing, password reset, OAuth, rate limiting, or server-side session revocation.
- No authentication changes to `sync-server/` yet (Step 4c).
- No changes to the Yjs or Pyodide runtime behaviour.

## Approach

### Backend (`server/app.py`)

- Load `server/.env` with `python-dotenv`; fail clearly at startup when required settings are missing, `SECRET_KEY` is the example placeholder or shorter than 32 characters, or `DB_PORT` is invalid.
- Open one PyMySQL connection per request using `flask.g` and close it on app-context teardown. Use `DictCursor` and `utf8mb4`.
- `POST /api/register`: validate JSON, username, and password; hash with `generate_password_hash(password, method='scrypt')`; `INSERT INTO users (username, password_hash) VALUES (%s, %s)`. Catch `IntegrityError` with code 1062 and return `409`; otherwise commit, store `user_id` in a cleared session, and return `201 { user }`.
- `POST /api/login`: look up by username with a parameterised query, verify using `check_password_hash`. The same `401` message is returned for an unknown username or wrong password. On success, clear and repopulate the session and return `{ user }`.
- `POST /api/logout`: clear the session and return `{ ok: true }`.
- `GET /api/me`: read `user_id` from the session, load the user, and return `{ user }` or `401`.
- Public user responses include only `id` and `username`; `password_hash` is never serialised.
- Set session cookie flags and a 16 KB request body limit. Database failures return generic JSON errors.
- `app.run(host='127.0.0.1', port=..., debug=...)` with debug false unless `FLASK_DEBUG` is explicitly truthy.

### Database (`server/schema.sql` and README)

- `code_editor` uses `utf8mb4` / `utf8mb4_0900_ai_ci`.
- `users`: `id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY`, `username VARCHAR(32) NOT NULL UNIQUE`, `password_hash VARCHAR(255) NOT NULL`, `created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`, InnoDB.
- README shows how to run `schema.sql`, create `editor_app` with a password and only `SELECT, INSERT` grants on `code_editor.*`, and run `FLUSH PRIVILEGES` (or restart MySQL) as root after creating the account.

### Client

- `client/vite.config.js`: shared `/api` proxy targeting `http://127.0.0.1:5000` for `server.proxy` and `preview.proxy`.
- `client/src/api.js`: fetch wrapper with `credentials: 'same-origin'`, JSON body, error extraction, friendly network error, and `register`, `login`, `logout`, `me` helpers.
- `client/src/AuthScreen.jsx`: single dark card switching between Log in and Register; controlled username/password inputs, submit busy state, error alert, hints for username/password rules.
- `client/src/App.jsx`:
  - On mount call `/api/me`; show a checking message while waiting. A `401` means logged out; other errors show the auth screen with the error.
  - Logged out: render `AuthScreen`.
  - Logged in: render a separate `Workspace` component so the editor and Python worker unmount and stop on logout.
  - Toolbar shows signed-in username and Logout button; logout calls `/api/logout`, then clears local user on success or shows an error on failure.
- `client/src/index.css`: dark auth-card, form, error, loading, and account toolbar styles matching the editor.

### Tests and verification

- Temporary Python API script against the temporary MySQL 8.4 instance using `app.test_client()`: registration/login/logout/me, hashing and salts, validation limits, duplicate constraint handling (including case-insensitive duplicates), injection strings, cookie flags, no hash leakage, generic login errors.
- Run `FLUSH PRIVILEGES` and restart the temporary MySQL instance, then verify PyMySQL `editor_app` login still works with `caching_sha2_password` + `cryptography`.
- Temporary Playwright suite through the Vite proxy on both dev and production preview: login screen first, register auto-login, refresh persistence, logout, wrong password error, duplicate username error, cookie flags, same-origin `/api` requests, collaborative sync between two tabs, and Pyodide Run still working.
- `npm run build` and final `git diff --check`; commit without AI trailers.

## Choices

- Flask's signed-cookie session keeps the backend small. Logout clears the browser's cookie, but a copied cookie remains valid until expiry or `SECRET_KEY` rotation; this is documented in the README.
- Usernames use MySQL's case-insensitive collation, so `Alice` and `alice` count as the same username.
- Existing temp-database test setup lets us verify against real MySQL 8.4 without modifying the user's stopped Windows MySQL service.
