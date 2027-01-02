import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from pathlib import Path

import pymysql
from dbutils.pooled_db import PooledDB
from dotenv import load_dotenv
from flask import Flask, g, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / '.env')

USERNAME_PATTERN = re.compile(r'^[A-Za-z0-9_]{3,32}$')
PUBLIC_ID_PATTERN = re.compile(r'^[A-Za-z0-9_-]{16}$')
ROOM_NAME_MAX_LENGTH = 80
PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 128
SECRET_KEY_MIN_LENGTH = 32
SECRET_KEY_PLACEHOLDER = 'replace-with-a-long-random-string'
WS_TOKEN_SECRET_MIN_LENGTH = 32
WS_TOKEN_SECRET_PLACEHOLDER = 'replace-with-a-shared-ws-token-secret'
WS_TOKEN_TTL_DEFAULT = 60
WS_TOKEN_TTL_MIN = 1
WS_TOKEN_TTL_MAX = 3600
REQUIRED_SETTINGS = (
    'SECRET_KEY',
    'DB_HOST',
    'DB_PORT',
    'DB_USER',
    'DB_NAME',
    'DB_PASSWORD',
)


def env_flag(name):
    return os.getenv(name, '').strip().lower() in {'1', 'true', 'yes', 'on'}


def load_config():
    missing = [name for name in REQUIRED_SETTINGS if not os.getenv(name, '').strip()]
    if missing:
        raise RuntimeError(
            'Missing required setting(s) in server/.env: '
            + ', '.join(missing)
            + '. Copy server/.env.example to server/.env and fill it in.'
        )

    secret_key = os.getenv('SECRET_KEY', '').strip()
    if secret_key == SECRET_KEY_PLACEHOLDER:
        raise RuntimeError(
            'SECRET_KEY in server/.env is still the example placeholder. '
            'Generate a random key with: python -c "import secrets; print(secrets.token_hex(32))"'
        )
    if len(secret_key) < SECRET_KEY_MIN_LENGTH:
        raise RuntimeError(
            f'SECRET_KEY in server/.env must be at least {SECRET_KEY_MIN_LENGTH} characters. '
            'Generate one with: python -c "import secrets; print(secrets.token_hex(32))"'
        )

    ws_token_secret = os.getenv('WS_TOKEN_SECRET', '').strip()
    if not ws_token_secret:
        raise RuntimeError(
            'Missing required setting WS_TOKEN_SECRET in server/.env. '
            'Use the same value as sync-server/.env.'
        )
    if ws_token_secret == WS_TOKEN_SECRET_PLACEHOLDER:
        raise RuntimeError(
            'WS_TOKEN_SECRET in server/.env is still the example placeholder. '
            'Generate a random shared secret with: python -c "import secrets; print(secrets.token_hex(32))"'
        )
    if len(ws_token_secret) < WS_TOKEN_SECRET_MIN_LENGTH:
        raise RuntimeError(
            f'WS_TOKEN_SECRET in server/.env must be at least {WS_TOKEN_SECRET_MIN_LENGTH} characters. '
            'Generate one with: python -c "import secrets; print(secrets.token_hex(32))"'
        )

    try:
        db_port = int(os.getenv('DB_PORT'))
        if not 1 <= db_port <= 65535:
            raise ValueError
    except ValueError:
        raise RuntimeError('DB_PORT in server/.env must be a number from 1 to 65535.') from None

    try:
        db_pool_size = int(os.getenv('DB_POOL_SIZE', '10'))
        if not 1 <= db_pool_size <= 100:
            raise ValueError
    except ValueError:
        raise RuntimeError('DB_POOL_SIZE in server/.env must be a number from 1 to 100.') from None

    try:
        ws_token_ttl = int(os.getenv('WS_TOKEN_TTL_SECONDS', str(WS_TOKEN_TTL_DEFAULT)))
        if not WS_TOKEN_TTL_MIN <= ws_token_ttl <= WS_TOKEN_TTL_MAX:
            raise ValueError
    except ValueError:
        raise RuntimeError(
            f'WS_TOKEN_TTL_SECONDS in server/.env must be a number from '
            f'{WS_TOKEN_TTL_MIN} to {WS_TOKEN_TTL_MAX}.'
        ) from None

    return {
        'SECRET_KEY': secret_key,
        'DB_HOST': os.getenv('DB_HOST'),
        'DB_PORT': db_port,
        'DB_USER': os.getenv('DB_USER'),
        'DB_NAME': os.getenv('DB_NAME'),
        'DB_PASSWORD': os.getenv('DB_PASSWORD'),
        'DB_POOL_SIZE': db_pool_size,
        'SESSION_COOKIE_SECURE': env_flag('SESSION_COOKIE_SECURE'),
        'WS_TOKEN_SECRET': ws_token_secret,
        'WS_TOKEN_TTL_SECONDS': ws_token_ttl,
    }


config = load_config()

app = Flask(__name__)
app.config.update(
    SECRET_KEY=config['SECRET_KEY'],
    DB_HOST=config['DB_HOST'],
    DB_PORT=config['DB_PORT'],
    DB_USER=config['DB_USER'],
    DB_NAME=config['DB_NAME'],
    DB_PASSWORD=config['DB_PASSWORD'],
    DB_POOL_SIZE=config['DB_POOL_SIZE'],
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE='Lax',
    SESSION_COOKIE_SECURE=config['SESSION_COOKIE_SECURE'],
    WS_TOKEN_SECRET=config['WS_TOKEN_SECRET'],
    WS_TOKEN_TTL_SECONDS=config['WS_TOKEN_TTL_SECONDS'],
    MAX_CONTENT_LENGTH=16 * 1024,
)

db_pool = PooledDB(
    creator=pymysql,
    mincached=0,
    maxcached=config['DB_POOL_SIZE'],
    maxconnections=config['DB_POOL_SIZE'],
    blocking=True,
    ping=1,
    host=config['DB_HOST'],
    port=config['DB_PORT'],
    user=config['DB_USER'],
    password=config['DB_PASSWORD'],
    database=config['DB_NAME'],
    charset='utf8mb4',
    cursorclass=pymysql.cursors.DictCursor,
    connect_timeout=5,
)


def get_db():
    """Borrow one pooled MySQL connection per request through flask.g."""
    if 'db' not in g:
        g.db = db_pool.connection()
    return g.db


@app.teardown_appcontext
def close_db(error):
    db = g.pop('db', None)
    if db is not None:
        try:
            if error is not None:
                db.rollback()
        finally:
            db.close()


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify(error='Request body is too large.'), 413


@app.errorhandler(pymysql.MySQLError)
def database_error(error):
    app.logger.error('Database error: %s', error)
    return jsonify(error='Database error. Please try again.'), 500


@app.post('/api/register')
def register():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='Send a JSON object.'), 400

    username = data.get('username')
    password = data.get('password')
    if not isinstance(username, str) or not isinstance(password, str):
        return jsonify(error='Username and password are required.'), 400

    if not USERNAME_PATTERN.fullmatch(username):
        return jsonify(error='Username must be 3-32 letters, numbers, or underscores.'), 400

    if not PASSWORD_MIN_LENGTH <= len(password) <= PASSWORD_MAX_LENGTH:
        return jsonify(error='Password must be between 8 and 128 characters.'), 400

    # scrypt includes a random salt, so equal passwords get different hashes.
    password_hash = generate_password_hash(password, method='scrypt')
    db = get_db()
    try:
        with db.cursor() as cursor:
            # The UNIQUE index on username catches duplicates safely, even under a race.
            cursor.execute(
                'INSERT INTO users (username, password_hash) VALUES (%s, %s)',
                (username, password_hash),
            )
            user_id = cursor.lastrowid
        db.commit()
    except pymysql.err.IntegrityError as error:
        db.rollback()
        # MySQL error 1062 is "Duplicate entry" for a UNIQUE key.
        if error.args and error.args[0] == 1062:
            return jsonify(error='That username is already taken.'), 409
        raise
    except Exception:
        db.rollback()
        raise

    session.clear()
    session['user_id'] = user_id
    return jsonify(user={'id': user_id, 'username': username}), 201


@app.post('/api/login')
def login():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='Send a JSON object.'), 400

    username = data.get('username')
    password = data.get('password')
    if not isinstance(username, str) or not isinstance(password, str):
        return jsonify(error='Username and password are required.'), 400

    # No valid account can use a username or password outside these limits.
    if not username or not password or len(username) > 32 or len(password) > PASSWORD_MAX_LENGTH:
        return jsonify(error='Incorrect username or password.'), 401

    with get_db().cursor() as cursor:
        cursor.execute(
            'SELECT id, username, password_hash FROM users WHERE username = %s',
            (username,),
        )
        user = cursor.fetchone()

    if user is None or not check_password_hash(user['password_hash'], password):
        return jsonify(error='Incorrect username or password.'), 401

    session.clear()
    session['user_id'] = user['id']
    return jsonify(user={'id': user['id'], 'username': user['username']}), 200


@app.post('/api/logout')
def logout():
    session.clear()
    return jsonify(ok=True), 200


def get_current_user():
    user_id = session.get('user_id')
    if not isinstance(user_id, int):
        return None

    with get_db().cursor() as cursor:
        cursor.execute('SELECT id, username FROM users WHERE id = %s', (user_id,))
        user = cursor.fetchone()

    if user is None:
        session.clear()
    return user


@app.get('/api/me')
def me():
    user = get_current_user()
    if user is None:
        return jsonify(error='Not logged in.'), 401
    return jsonify(user=user), 200


def room_to_json(row, user_id):
    last_edited = row.get('last_edited') or row['created_at']
    return {
        'publicId': row['public_id'],
        'name': row['name'],
        'ownerId': row['owner_id'],
        'ownerUsername': row['owner_username'],
        'isOwner': row['owner_id'] == user_id,
        'createdAt': row['created_at'].isoformat(timespec='seconds'),
        'lastEdited': last_edited.isoformat(timespec='seconds'),
    }


def load_room_summary(db, room_id):
    with db.cursor() as cursor:
        cursor.execute(
            'SELECT r.id, r.public_id, r.name, r.owner_id, owner.username AS owner_username, '
            'r.created_at, COALESCE(s.updated_at, r.created_at) AS last_edited '
            'FROM rooms r '
            'JOIN users owner ON owner.id = r.owner_id '
            'LEFT JOIN room_states s ON s.room_id = r.id '
            'WHERE r.id = %s',
            (room_id,),
        )
        return cursor.fetchone()


@app.post('/api/rooms')
def create_room():
    user = get_current_user()
    if user is None:
        return jsonify(error='Not logged in.'), 401

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='Send a JSON object.'), 400

    name = data.get('name')
    if not isinstance(name, str):
        return jsonify(error='Room name is required.'), 400
    name = name.strip()
    if not 1 <= len(name) <= ROOM_NAME_MAX_LENGTH:
        return jsonify(error='Room name must be between 1 and 80 characters.'), 400

    db = get_db()
    room_id = None
    for attempt in range(5):
        public_id = secrets.token_urlsafe(12)
        try:
            with db.cursor() as cursor:
                cursor.execute(
                    'INSERT INTO rooms (public_id, name, owner_id) VALUES (%s, %s, %s)',
                    (public_id, name, user['id']),
                )
                room_id = cursor.lastrowid
                cursor.execute(
                    'INSERT INTO room_members (room_id, user_id) VALUES (%s, %s)',
                    (room_id, user['id']),
                )
            db.commit()
            break
        except pymysql.err.IntegrityError as error:
            db.rollback()
            # Public IDs are random; a duplicate (1062) just gets a new ID.
            if error.args and error.args[0] == 1062 and attempt < 4:
                continue
            raise
        except Exception:
            db.rollback()
            raise

    return jsonify(room=room_to_json(load_room_summary(db, room_id), user['id'])), 201


@app.get('/api/rooms')
def list_rooms():
    user = get_current_user()
    if user is None:
        return jsonify(error='Not logged in.'), 401

    with get_db().cursor() as cursor:
        cursor.execute(
            'SELECT r.public_id, r.name, r.owner_id, owner.username AS owner_username, '
            'r.created_at, COALESCE(s.updated_at, r.created_at) AS last_edited '
            'FROM room_members m '
            'JOIN rooms r ON r.id = m.room_id '
            'JOIN users owner ON owner.id = r.owner_id '
            'LEFT JOIN room_states s ON s.room_id = r.id '
            'WHERE m.user_id = %s '
            'ORDER BY last_edited DESC, r.id DESC',
            (user['id'],),
        )
        rows = cursor.fetchall()

    return jsonify(rooms=[room_to_json(row, user['id']) for row in rows]), 200


@app.post('/api/rooms/join')
def join_room():
    user = get_current_user()
    if user is None:
        return jsonify(error='Not logged in.'), 401

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='Send a JSON object.'), 400

    public_id = data.get('publicId')
    if not isinstance(public_id, str) or not public_id.strip():
        return jsonify(error='Room code is required.'), 400
    public_id = public_id.strip()
    if not PUBLIC_ID_PATTERN.fullmatch(public_id):
        return jsonify(error='That does not look like a room code.'), 400

    db = get_db()
    with db.cursor() as cursor:
        cursor.execute(
            'SELECT id FROM rooms WHERE public_id = %s',
            (public_id,),
        )
        room = cursor.fetchone()
    if room is None:
        return jsonify(error='Room not found.'), 404

    try:
        with db.cursor() as cursor:
            cursor.execute(
                'INSERT INTO room_members (room_id, user_id) VALUES (%s, %s)',
                (room['id'], user['id']),
            )
        db.commit()
    except pymysql.err.IntegrityError as error:
        db.rollback()
        # Already a member: joining again is a no-op.
        if not (error.args and error.args[0] == 1062):
            raise

    return jsonify(room=room_to_json(load_room_summary(db, room['id']), user['id'])), 200


def create_ws_token(user_id, public_id, *, now=None):
    issued_at = time.time() if now is None else now
    payload = {
        'sub': user_id,
        'room': public_id,
        'exp': int(issued_at) + app.config['WS_TOKEN_TTL_SECONDS'],
    }
    payload_part = base64.urlsafe_b64encode(
        json.dumps(payload, separators=(',', ':')).encode('utf-8')
    ).rstrip(b'=').decode('ascii')
    signature = hmac.new(
        app.config['WS_TOKEN_SECRET'].encode('utf-8'),
        payload_part.encode('ascii'),
        hashlib.sha256,
    ).digest()
    signature_part = base64.urlsafe_b64encode(signature).rstrip(b'=').decode('ascii')
    return f'{payload_part}.{signature_part}'


@app.post('/api/rooms/ws-token')
def create_room_ws_token():
    user = get_current_user()
    if user is None:
        return jsonify(error='Not logged in.'), 401

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='Send a JSON object.'), 400

    public_id = data.get('publicId')
    if not isinstance(public_id, str) or not public_id.strip():
        return jsonify(error='Room code is required.'), 400
    public_id = public_id.strip()
    if not PUBLIC_ID_PATTERN.fullmatch(public_id):
        return jsonify(error='That does not look like a room code.'), 400

    with get_db().cursor() as cursor:
        cursor.execute(
            'SELECT r.id, m.user_id AS member_id '
            'FROM rooms r '
            'LEFT JOIN room_members m ON m.room_id = r.id AND m.user_id = %s '
            'WHERE r.public_id = %s',
            (user['id'], public_id),
        )
        room = cursor.fetchone()
    if room is None:
        return jsonify(error='Room not found.'), 404
    if room['member_id'] is None:
        return jsonify(error='You are not a member of this room.'), 403

    token = create_ws_token(user['id'], public_id)
    return jsonify(token=token, expiresIn=app.config['WS_TOKEN_TTL_SECONDS']), 200


if __name__ == '__main__':
    app.run(
        host='127.0.0.1',
        port=int(os.getenv('PORT', '5000')),
        debug=env_flag('FLASK_DEBUG'),
    )
