"""Room API tests. Run against a disposable *_test database, never code_editor."""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

import pymysql

DB_NAME = os.environ.get('DB_NAME', '')
if not DB_NAME.endswith('_test'):
    raise RuntimeError(
        'Refusing to run room API tests without a separate test database. '
        'Set DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME=<something>_test in the environment.'
    )

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import app, config  # noqa: E402

PUBLIC_ID_PATTERN = re.compile(r'^[A-Za-z0-9_-]{16}$')
PASSWORD = 'Password-123'


class RoomApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert app.config['DB_NAME'] == DB_NAME
        app.config['TESTING'] = True

    def setUp(self):
        self.suffix = secrets.token_hex(5)
        self.alice, self.alice_id = self.register_client(f'a_{self.suffix}')
        self.bob, self.bob_id = self.register_client(f'b_{self.suffix}')

    def register_client(self, username):
        client = app.test_client()
        response = client.post('/api/register', json={'username': username, 'password': PASSWORD})
        self.assertEqual(response.status_code, 201, response.get_json())
        return client, response.get_json()['user']['id']

    def create_room(self, client, name='Room'):
        response = client.post('/api/rooms', json={'name': name})
        self.assertEqual(response.status_code, 201, response.get_json())
        return response.get_json()['room']

    def test_unauthenticated_room_endpoints_return_401(self):
        client = app.test_client()
        self.assertEqual(client.post('/api/rooms', json={'name': 'x'}).status_code, 401)
        self.assertEqual(client.get('/api/rooms').status_code, 401)
        self.assertEqual(client.post('/api/rooms/join', json={'publicId': 'a' * 16}).status_code, 401)
        self.assertEqual(client.get('/api/me').status_code, 401)

    def test_create_room_returns_owner_membership_and_lists_it(self):
        room = self.create_room(self.alice, '  Study room  ')
        self.assertRegex(room['publicId'], PUBLIC_ID_PATTERN)
        self.assertEqual(room['name'], 'Study room')
        self.assertEqual(room['ownerId'], self.alice_id)
        self.assertEqual(room['ownerUsername'], f'a_{self.suffix}')
        self.assertTrue(room['isOwner'])
        self.assertEqual(room['lastEdited'], room['createdAt'])

        rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual(len(rooms), 1)
        self.assertEqual(rooms[0], room)

        # Being the owner is enough; no explicit join call was needed.
        bob_rooms = self.bob.get('/api/rooms').get_json()['rooms']
        self.assertEqual(bob_rooms, [])

    def test_create_room_validation(self):
        invalid_bodies = [
            {},
            {'name': ''},
            {'name': '   '},
            {'name': 'x' * 81},
            {'name': 123},
            {'name': None},
            ['not', 'an', 'object'],
        ]
        for body in invalid_bodies:
            with self.subTest(body=body):
                response = self.alice.post('/api/rooms', json=body)
                self.assertEqual(response.status_code, 400)
        response = self.alice.post('/api/rooms', data='name=x', content_type='text/plain')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.alice.get('/api/rooms').get_json()['rooms'], [])

        max_room = self.create_room(self.alice, 'x' * 80)
        self.assertEqual(len(max_room['name']), 80)

    def test_join_is_idempotent_and_grants_room_visibility(self):
        room = self.create_room(self.alice)
        public_id = room['publicId']

        joined = self.bob.post('/api/rooms/join', json={'publicId': public_id})
        self.assertEqual(joined.status_code, 200)
        joined_room = joined.get_json()['room']
        self.assertEqual(joined_room['publicId'], public_id)
        self.assertEqual(joined_room['ownerUsername'], f'a_{self.suffix}')
        self.assertFalse(joined_room['isOwner'])

        again = self.bob.post('/api/rooms/join', json={'publicId': f'  {public_id}  '})
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.get_json()['room']['publicId'], public_id)

        bob_rooms = self.bob.get('/api/rooms').get_json()['rooms']
        self.assertEqual([r['publicId'] for r in bob_rooms], [public_id])
        self.assertFalse(bob_rooms[0]['isOwner'])

        alice_rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual([r['publicId'] for r in alice_rooms], [public_id])
        self.assertTrue(alice_rooms[0]['isOwner'])

    def test_join_validation_unknown_room_and_case_sensitive_ids(self):
        room = self.create_room(self.alice)
        public_id = room['publicId']

        for body, expected in [
            ({}, 400),
            ({'publicId': ''}, 400),
            ({'publicId': '   '}, 400),
            ({'publicId': 'short'}, 400),
            ({'publicId': 'a' * 17}, 400),
            ({'publicId': '!' * 16}, 400),
            ({'publicId': 1234567890123456}, 400),
            ({'publicId': 'z' * 16}, 404),
            (['x'], 400),
        ]:
            with self.subTest(body=body):
                response = self.bob.post('/api/rooms/join', json=body)
                self.assertEqual(response.status_code, expected)

        self.assertTrue(any(c.isalpha() for c in public_id))
        flipped = public_id.swapcase()
        if flipped != public_id:
            self.assertEqual(
                self.bob.post('/api/rooms/join', json={'publicId': flipped}).status_code,
                404,
            )
        self.assertEqual(self.bob.get('/api/rooms').get_json()['rooms'], [])

    def test_room_name_is_stored_literally(self):
        hostile = "'); DROP TABLE rooms; -- \u2603"
        room = self.create_room(self.alice, hostile)
        self.assertEqual(room['name'], hostile)
        listed = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual(listed[0]['name'], hostile)
        second = self.create_room(self.alice, 'still works')
        self.assertEqual(second['name'], 'still works')

    def test_logout_clears_access_until_login_again(self):
        self.create_room(self.alice)
        self.assertEqual(self.alice.post('/api/logout').status_code, 200)
        self.assertEqual(self.alice.get('/api/rooms').status_code, 401)
        self.assertEqual(self.alice.post('/api/rooms', json={'name': 'x'}).status_code, 401)

        login = self.alice.post('/api/login', json={'username': f'a_{self.suffix}', 'password': PASSWORD})
        self.assertEqual(login.status_code, 200)
        rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual(len(rooms), 1)

    def test_last_edited_uses_saved_state_timestamp_and_orders_rooms(self):
        first = self.create_room(self.alice, 'First')
        second = self.create_room(self.alice, 'Second')
        # Same-second creation is ordered newest room first.
        rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual([r['publicId'] for r in rooms], [second['publicId'], first['publicId']])

        connection = pymysql.connect(
            host=config['DB_HOST'],
            port=config['DB_PORT'],
            user=config['DB_USER'],
            password=config['DB_PASSWORD'],
            database=config['DB_NAME'],
            charset='utf8mb4',
            autocommit=True,
        )
        try:
            with connection.cursor() as cursor:
                cursor.execute('SELECT id, public_id FROM rooms WHERE public_id IN (%s, %s)',
                               (first['publicId'], second['publicId']))
                ids = {row[1]: row[0] for row in cursor.fetchall()}
                cursor.execute(
                    'INSERT INTO room_states (room_id, state, updated_at) VALUES (%s, %s, %s)',
                    (ids[first['publicId']], b'state-one', '2030-01-02 03:04:05.678'),
                )
                cursor.execute(
                    'INSERT INTO room_states (room_id, state, updated_at) VALUES (%s, %s, %s)',
                    (ids[second['publicId']], b'state-two', '2030-01-02 03:04:06.789'),
                )
        finally:
            connection.close()

        rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual([r['publicId'] for r in rooms], [second['publicId'], first['publicId']])
        self.assertEqual(rooms[1]['lastEdited'], '2030-01-02T03:04:05')
        self.assertEqual(rooms[0]['lastEdited'], '2030-01-02T03:04:06')

        # Newer saved state on the older room moves it to the top.
        connection = pymysql.connect(
            host=config['DB_HOST'],
            port=config['DB_PORT'],
            user=config['DB_USER'],
            password=config['DB_PASSWORD'],
            database=config['DB_NAME'],
            charset='utf8mb4',
            autocommit=True,
        )
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    'UPDATE room_states SET updated_at = %s WHERE room_id = %s',
                    ('2030-01-02 03:04:07.000', ids[first['publicId']]),
                )
        finally:
            connection.close()
        rooms = self.alice.get('/api/rooms').get_json()['rooms']
        self.assertEqual([r['publicId'] for r in rooms], [first['publicId'], second['publicId']])

    def test_pool_serves_more_concurrent_requests_than_pool_size(self):
        room = self.create_room(self.alice)
        workers = 14
        bar = __import__('threading').Barrier(workers)

        def fetch():
            client = app.test_client()
            with client.session_transaction() as session:
                session['user_id'] = self.alice_id
            bar.wait(timeout=10)
            response = client.get('/api/rooms')
            return response.status_code, response.get_json()

        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda _: fetch(), range(workers)))

        for status, payload in results:
            self.assertEqual(status, 200)
            self.assertEqual(payload['rooms'][0]['publicId'], room['publicId'])

    def decode_token(self, token):
        self.assertEqual(token.count('.'), 1, token)
        payload_part, signature_part = token.split('.')
        self.assertRegex(payload_part, r'^[A-Za-z0-9_-]+$')
        self.assertRegex(signature_part, r'^[A-Za-z0-9_-]+$')

        def unb64(value):
            return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))

        return payload_part, unb64(signature_part), json.loads(unb64(payload_part).decode('utf-8'))

    def test_ws_token_requires_login_and_valid_input(self):
        room = self.create_room(self.alice)
        logged_out = app.test_client()
        response = logged_out.post('/api/rooms/ws-token', json={'publicId': room['publicId']})
        self.assertEqual(response.status_code, 401)

        for body, expected in [
            ({}, 400),
            ({'publicId': ''}, 400),
            ({'publicId': '   '}, 400),
            ({'publicId': 'short'}, 400),
            ({'publicId': 'a' * 17}, 400),
            ({'publicId': '!' * 16}, 400),
            ({'publicId': 1234567890123456}, 400),
            (['x'], 400),
        ]:
            with self.subTest(body=body):
                response = self.alice.post('/api/rooms/ws-token', json=body)
                self.assertEqual(response.status_code, expected)
                self.assertIn('error', response.get_json())
        response = self.alice.post('/api/rooms/ws-token', data='publicId=x', content_type='text/plain')
        self.assertEqual(response.status_code, 400)

    def test_ws_token_only_for_room_members_and_unknown_room_is_404(self):
        room = self.create_room(self.alice)
        public_id = room['publicId']
        unknown_id = secrets.token_urlsafe(12)
        self.assertNotEqual(unknown_id, public_id)

        self.assertEqual(
            self.bob.post('/api/rooms/ws-token', json={'publicId': public_id}).status_code,
            403,
        )
        self.assertEqual(
            self.bob.post('/api/rooms/ws-token', json={'publicId': unknown_id}).status_code,
            404,
        )
        self.assertEqual(
            self.alice.post('/api/rooms/ws-token', json={'publicId': unknown_id}).status_code,
            404,
        )

        before = int(time.time())
        owner_response = self.alice.post('/api/rooms/ws-token', json={'publicId': public_id})
        after = int(time.time())
        self.assertEqual(owner_response.status_code, 200)
        owner_body = owner_response.get_json()
        self.assertEqual(set(owner_body), {'token', 'expiresIn'})
        self.assertEqual(owner_body['expiresIn'], 60)

        payload_part, signature, payload = self.decode_token(owner_body['token'])
        self.assertEqual(set(payload), {'sub', 'room', 'exp'})
        self.assertEqual(payload['sub'], self.alice_id)
        self.assertEqual(payload['room'], public_id)
        self.assertIsInstance(payload['exp'], int)
        self.assertGreaterEqual(payload['exp'], before + 60)
        self.assertLessEqual(payload['exp'], after + 60)
        expected_signature = hmac.new(
            app.config['WS_TOKEN_SECRET'].encode('utf-8'),
            payload_part.encode('ascii'),
            hashlib.sha256,
        ).digest()
        self.assertEqual(signature, expected_signature)

        joined = self.bob.post('/api/rooms/join', json={'publicId': public_id})
        self.assertEqual(joined.status_code, 200)
        member_response = self.bob.post('/api/rooms/ws-token', json={'publicId': f'  {public_id}  '})
        self.assertEqual(member_response.status_code, 200)
        member_body = member_response.get_json()
        _, _, member_payload = self.decode_token(member_body['token'])
        self.assertEqual(member_payload['sub'], self.bob_id)
        self.assertEqual(member_payload['room'], public_id)
        self.assertNotEqual(member_body['token'], owner_body['token'])

    def test_ws_token_ttl_uses_configured_seconds(self):
        room = self.create_room(self.alice)
        original_ttl = app.config['WS_TOKEN_TTL_SECONDS']
        try:
            app.config['WS_TOKEN_TTL_SECONDS'] = 7
            before = int(time.time())
            response = self.alice.post('/api/rooms/ws-token', json={'publicId': room['publicId']})
            after = int(time.time())
        finally:
            app.config['WS_TOKEN_TTL_SECONDS'] = original_ttl
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['expiresIn'], 7)
        _, _, payload = self.decode_token(body['token'])
        self.assertGreaterEqual(payload['exp'], before + 7)
        self.assertLessEqual(payload['exp'], after + 7)


class TokenConfigTests(unittest.TestCase):
    BASE_ENV = {
        'SECRET_KEY': 's' * 32,
        'DB_HOST': '127.0.0.1',
        'DB_PORT': '3306',
        'DB_USER': 'editor_app',
        'DB_NAME': 'code_editor',
        'DB_PASSWORD': 'db-password',
        'WS_TOKEN_SECRET': 'w' * 40,
    }

    def env_with(self, **overrides):
        env = dict(self.BASE_ENV)
        for key, value in overrides.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
        return env

    def test_load_config_requires_valid_ws_token_secret_and_ttl(self):
        from app import load_config

        with mock.patch.dict(os.environ, self.env_with(), clear=True):
            loaded = load_config()
        self.assertEqual(loaded['WS_TOKEN_SECRET'], self.BASE_ENV['WS_TOKEN_SECRET'])
        self.assertEqual(loaded['WS_TOKEN_TTL_SECONDS'], 60)

        cases = [
            ({'WS_TOKEN_SECRET': None}, 'WS_TOKEN_SECRET'),
            ({'WS_TOKEN_SECRET': '   '}, 'WS_TOKEN_SECRET'),
            ({'WS_TOKEN_SECRET': 'replace-with-a-shared-ws-token-secret'}, 'WS_TOKEN_SECRET'),
            ({'WS_TOKEN_SECRET': 'short'}, 'WS_TOKEN_SECRET'),
            ({'WS_TOKEN_TTL_SECONDS': '0'}, 'WS_TOKEN_TTL_SECONDS'),
            ({'WS_TOKEN_TTL_SECONDS': '3601'}, 'WS_TOKEN_TTL_SECONDS'),
            ({'WS_TOKEN_TTL_SECONDS': 'abc'}, 'WS_TOKEN_TTL_SECONDS'),
        ]
        for overrides, name in cases:
            with self.subTest(overrides=overrides):
                with mock.patch.dict(os.environ, self.env_with(**overrides), clear=True):
                    with self.assertRaisesRegex(RuntimeError, name):
                        load_config()

        with mock.patch.dict(os.environ, self.env_with(WS_TOKEN_TTL_SECONDS='45'), clear=True):
            self.assertEqual(load_config()['WS_TOKEN_TTL_SECONDS'], 45)


if __name__ == '__main__':
    unittest.main(verbosity=2)
