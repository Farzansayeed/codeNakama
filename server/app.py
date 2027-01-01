import os
import re
from pathlib import Path

import pymysql
from dotenv import load_dotenv
from flask import Flask, g, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / '.env')

USERNAME_PATTERN = re.compile(r'^[A-Za-z0-9_]{3,32}$')
PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 128
SECRET_KEY_MIN_LENGTH = 32
SECRET_KEY_PLACEHOLDER = 'replace-with-a-long-random-string'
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

    try:
        db_port = int(os.getenv('DB_PORT'))
        if not 1 <= db_port <= 65535:
            raise ValueError
    except ValueError:
        raise RuntimeError('DB_PORT in server/.env must be a number from 1 to 65535.') from None

    return {
        'SECRET_KEY': secret_key,
        'DB_HOST': os.getenv('DB_HOST'),
        'DB_PORT': db_port,
        'DB_USER': os.getenv('DB_USER'),
        'DB_NAME': os.getenv('DB_NAME'),
        'DB_PASSWORD': os.getenv('DB_PASSWORD'),
        'SESSION_COOKIE_SECURE': env_flag('SESSION_COOKIE_SECURE'),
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
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE='Lax',
    SESSION_COOKIE_SECURE=config['SESSION_COOKIE_SECURE'],
    MAX_CONTENT_LENGTH=16 * 1024,
)


def get_db():
    """Open one MySQL connection per request and reuse it through flask.g."""
    if 'db' not in g:
        g.db = pymysql.connect(
            host=app.config['DB_HOST'],
            port=app.config['DB_PORT'],
            user=app.config['DB_USER'],
            password=app.config['DB_PASSWORD'],
            database=app.config['DB_NAME'],
            charset='utf8mb4',
            cursorclass=pymysql.cursors.DictCursor,
            connect_timeout=5,
        )
    return g.db


@app.teardown_appcontext
def close_db(error):
    db = g.pop('db', None)
    if db is not None:
        if error is not None:
            db.rollback()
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


@app.get('/api/me')
def me():
    user_id = session.get('user_id')
    if not isinstance(user_id, int):
        return jsonify(error='Not logged in.'), 401

    with get_db().cursor() as cursor:
        cursor.execute('SELECT id, username FROM users WHERE id = %s', (user_id,))
        user = cursor.fetchone()

    if user is None:
        session.clear()
        return jsonify(error='Not logged in.'), 401

    return jsonify(user={'id': user['id'], 'username': user['username']}), 200


if __name__ == '__main__':
    app.run(
        host='127.0.0.1',
        port=int(os.getenv('PORT', '5000')),
        debug=env_flag('FLASK_DEBUG'),
    )
