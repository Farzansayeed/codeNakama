import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import mysql from 'mysql2/promise'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { createMysqlStore, createSyncServer } from '../src/server.js'
import { signWsToken } from '../src/ws-token.js'

// 100 concurrent users across 20 rooms (5 clients per room).
const ROOMS = 20
const CLIENTS_PER_ROOM = 5
const ROUNDS = 30
const EDIT_INTERVAL_MS = 200
const STARTER_SNIPPET = 'def greet(name):'
const TOTAL_CLIENTS = ROOMS * CLIENTS_PER_ROOM
const TOTAL_EDITS = TOTAL_CLIENTS * ROUNDS
const TOKEN_SECRET = randomBytes(32).toString('hex')
const ALLOWED_ORIGIN = 'http://localhost:5173'

const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE)

// Each y-websocket provider registers a process exit listener; 100 clients trip the default limit.
process.setMaxListeners(TOTAL_CLIENTS + 20)

function readDbConfig(env = process.env) {
  const required = ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_NAME', 'DB_PASSWORD']
  const missing = required.filter((name) => !String(env[name] ?? '').trim())
  if (missing.length > 0) {
    throw new Error(`Missing database setting(s): ${missing.join(', ')}`)
  }
  const database = String(env.DB_NAME).trim()
  if (database.toLowerCase() === 'code_editor') {
    throw new Error(
      'Refusing to run the load test against the "code_editor" database. '
      + 'Point DB_NAME at a separate test database such as code_editor_test.',
    )
  }
  const port = Number(env.DB_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be a number from 1 to 65535.')
  }
  const poolSize = env.DB_POOL_SIZE === undefined || env.DB_POOL_SIZE === ''
    ? 10
    : Number(env.DB_POOL_SIZE)
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 100) {
    throw new Error('DB_POOL_SIZE must be a number from 1 to 100.')
  }
  return {
    host: env.DB_HOST,
    port,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database,
    poolSize,
  }
}

async function waitFor(check, message, timeoutMs = 20000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      if (await check()) return
    } catch (error) {
      lastError = error
    }
    await delay(intervalMs)
  }
  const detail = lastError ? ` (${lastError.message})` : ''
  throw new Error(`Timed out waiting for ${message}${detail}`)
}

async function getHealth(httpUrl) {
  const response = await fetch(`${httpUrl}/health`)
  if (!response.ok) throw new Error(`/health returned ${response.status}`)
  return response.json()
}

async function waitForHealth(httpUrl, predicate, message, timeoutMs = 20000) {
  await waitFor(async () => predicate(await getHealth(httpUrl)), message, timeoutMs, 50)
}

function countOccurrences(text, token) {
  let count = 0
  let index = text.indexOf(token)
  while (index !== -1) {
    count += 1
    index = text.indexOf(token, index + token.length)
  }
  return count
}

function marker(clientId, round) {
  return `#c${clientId}-r${round}\n`
}

function validateRoomText(text, clientIds) {
  if (countOccurrences(text, STARTER_SNIPPET) !== 1) {
    throw new Error(`starter code appeared ${countOccurrences(text, STARTER_SNIPPET)} times`)
  }
  for (const clientId of clientIds) {
    for (let round = 0; round < ROUNDS; round += 1) {
      const count = countOccurrences(text, marker(clientId, round))
      if (count !== 1) {
        throw new Error(`marker c${clientId}-r${round} appeared ${count} times`)
      }
    }
  }
}

function decodeState(buffer) {
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, new Uint8Array(buffer))
    return doc.getText('code').toString()
  } finally {
    doc.destroy()
  }
}

class AllowedOriginWebSocket extends WebSocket {
  constructor(url, protocols) {
    if (protocols === undefined) {
      super(url, { origin: ALLOWED_ORIGIN })
    } else {
      super(url, protocols, { origin: ALLOWED_ORIGIN })
    }
  }
}

function openClient(url, publicId, clientId) {
  const doc = new Y.Doc()
  const token = signWsToken(
    {
      userId: 1,
      room: publicId,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
    TOKEN_SECRET,
  )
  const provider = new WebsocketProvider(url, publicId, doc, {
    disableBc: true,
    WebSocketPolyfill: AllowedOriginWebSocket,
    params: { token },
    maxBackoffTime: 500,
  })
  return { doc, provider, text: doc.getText('code'), clientId, publicId }
}

function closeClient(client) {
  client.provider.destroy()
  client.doc.destroy()
}

function waitForSync(provider, timeoutMs = 15000) {
  if (provider.synced) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('sync', onSync)
      reject(new Error('timed out waiting for sync'))
    }, timeoutMs)
    function onSync(isSynced) {
      if (!isSynced) return
      clearTimeout(timer)
      provider.off('sync', onSync)
      resolve()
    }
    provider.on('sync', onSync)
  })
}

function serverSaveStatus(provider) {
  let status = null
  for (const state of provider.awareness.getStates().values()) {
    if (state && typeof state.saveStatus === 'string') status = state.saveStatus
  }
  return status
}

async function startServer(db, logErrors) {
  const store = createMysqlStore(db)
  const server = createSyncServer({
    store,
    tokenSecret: TOKEN_SECRET,
    allowedOrigins: [ALLOWED_ORIGIN],
    host: '127.0.0.1',
    port: 0,
    shutdownTimeoutMs: 2000,
    logger: { error: (...args) => logErrors.push(args.join(' ')) },
  })
  const address = await server.listen()
  return {
    server,
    url: `ws://127.0.0.1:${address.port}`,
    httpUrl: `http://127.0.0.1:${address.port}`,
  }
}

async function seedRooms(db) {
  const pool = mysql.createPool({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    connectionLimit: 2,
  })
  try {
    const username = `load_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
    const [userResult] = await pool.execute(
      'INSERT INTO users (username, password_hash) VALUES (?, ?)',
      [username, 'load-test-no-login'],
    )
    const userId = userResult.insertId
    const rooms = []
    for (let index = 0; index < ROOMS; index += 1) {
      const publicId = randomBytes(12).toString('base64url')
      const [roomResult] = await pool.execute(
        'INSERT INTO rooms (public_id, name, owner_id) VALUES (?, ?, ?)',
        [publicId, `Load test room ${index + 1}`, userId],
      )
      await pool.execute(
        'INSERT INTO room_members (room_id, user_id) VALUES (?, ?)',
        [roomResult.insertId, userId],
      )
      rooms.push({ publicId, roomId: roomResult.insertId })
    }
    return { username, rooms }
  } finally {
    await pool.end()
  }
}

async function main() {
  const db = readDbConfig()
  console.log(
    `load test: ${TOTAL_CLIENTS} clients across ${ROOMS} rooms, `
    + `${ROUNDS} rounds (${TOTAL_EDITS} edits) against database "${db.database}"`,
  )

  const { rooms } = await seedRooms(db)
  const roomClients = rooms.map((room, roomIndex) => {
    const clientIds = []
    for (let slot = 0; slot < CLIENTS_PER_ROOM; slot += 1) {
      clientIds.push(roomIndex * CLIENTS_PER_ROOM + slot)
    }
    return clientIds
  })
  const publicIds = rooms.map((room) => room.publicId)

  const logErrors = []
  let server1 = null
  let server2 = null
  let clients = []
  const cleanupClients = () => {
    for (const client of clients) closeClient(client)
    clients = []
  }

  try {
    server1 = await startServer(db, logErrors)

    // Phase 1: connect 100 clients and confirm everyone sees the seeded room.
    clients = []
    for (const room of rooms) {
      for (let slot = 0; slot < CLIENTS_PER_ROOM; slot += 1) {
        const clientId = clients.length
        clients.push(openClient(server1.url, room.publicId, clientId))
      }
    }
    await Promise.all(clients.map((client) => waitForSync(client.provider)))
    await waitFor(() => rooms.every((_room, roomIndex) => {
      const roomTexts = clients
        .filter((client) => client.publicId === publicIds[roomIndex])
        .map((client) => client.text.toString())
      return roomTexts.length === CLIENTS_PER_ROOM
        && roomTexts.every((text) => text === roomTexts[0])
        && countOccurrences(roomTexts[0], STARTER_SNIPPET) === 1
    }), 'all clients to see the starter code')

    await waitForHealth(
      server1.httpUrl,
      (health) => health.saves >= ROOMS && health.pendingRooms === 0 && health.dirtyDocs === 0,
      'seed saves for all rooms',
    )
    const healthBeforeEdits = await getHealth(server1.httpUrl)
    const seedSaves = healthBeforeEdits.saves
    console.log(`seeded ${ROOMS} rooms (${seedSaves} saves, ${healthBeforeEdits.updates} updates)`)

    // Phase 2: all clients edit concurrently.
    const editStarted = Date.now()
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const client of clients) {
        client.text.insert(client.text.length, marker(client.clientId, round))
      }
      if (round < ROUNDS - 1) await delay(EDIT_INTERVAL_MS)
    }
    const editingMs = Date.now() - editStarted
    const editsEnded = Date.now()

    await waitFor(() => rooms.every((_room, roomIndex) => {
      const roomTexts = clients
        .filter((client) => client.publicId === publicIds[roomIndex])
        .map((client) => client.text.toString())
      if (!roomTexts.every((text) => text === roomTexts[0])) return false
      try {
        validateRoomText(roomTexts[0], roomClients[roomIndex])
        return true
      } catch {
        return false
      }
    }), 'all room edits to converge on every client', 30000, 100)
    const convergenceMs = Date.now() - editsEnded

    await waitForHealth(
      server1.httpUrl,
      (health) => health.dirtyDocs === 0 && health.pendingRooms === 0,
      'all pending saves to finish',
      30000,
    )
    await waitFor(
      () => clients.every((client) => serverSaveStatus(client.provider) === 'saved'),
      'every client to see Saved status',
      5000,
      100,
    )
    const healthAfterEdits = await getHealth(server1.httpUrl)
    const editSaves = healthAfterEdits.saves - seedSaves

    if (healthAfterEdits.saveErrors !== 0) {
      throw new Error(`expected zero save errors, got ${healthAfterEdits.saveErrors}`)
    }
    if (healthAfterEdits.updates < TOTAL_EDITS) {
      throw new Error(`expected at least ${TOTAL_EDITS} updates, got ${healthAfterEdits.updates}`)
    }
    if (editSaves < ROOMS) {
      throw new Error(`expected at least ${ROOMS} edit saves, got ${editSaves}`)
    }
    if (editSaves > ROOMS * 3) {
      throw new Error(`expected at most ${ROOMS * 3} edit saves, got ${editSaves}`)
    }
    if (healthAfterEdits.saves * 10 >= healthAfterEdits.updates) {
      throw new Error(
        `saves (${healthAfterEdits.saves}) should be far fewer than updates (${healthAfterEdits.updates})`,
      )
    }
    if (
      healthAfterEdits.connections !== TOTAL_CLIENTS
      || healthAfterEdits.docs !== ROOMS
      || healthAfterEdits.dirtyDocs !== 0
      || healthAfterEdits.pendingRooms !== 0
    ) {
      throw new Error(`unexpected health after edits: ${JSON.stringify(healthAfterEdits)}`)
    }

    // Expected persisted text is whatever all clients converged on in each room.
    const expectedTexts = new Map()
    for (let roomIndex = 0; roomIndex < ROOMS; roomIndex += 1) {
      const sample = clients.find((client) => client.publicId === publicIds[roomIndex])
      validateRoomText(sample.text.toString(), roomClients[roomIndex])
      expectedTexts.set(publicIds[roomIndex], sample.text.toString())
    }

    // Phase 3: verify what reached MySQL.
    const checkConnection = await mysql.createConnection({
      host: db.host,
      port: db.port,
      user: db.user,
      password: db.password,
      database: db.database,
    })
    try {
      for (const room of rooms) {
        const [rows] = await checkConnection.execute(
          'SELECT state FROM room_states WHERE room_id = ?',
          [room.roomId],
        )
        if (rows.length !== 1) {
          throw new Error(`room ${room.publicId} has ${rows.length} saved state rows`)
        }
        const text = decodeState(rows[0].state)
        validateRoomText(text, roomClients[rooms.indexOf(room)])
        if (text !== expectedTexts.get(room.publicId)) {
          throw new Error(`persisted text for room ${room.publicId} differs from clients`)
        }
      }
    } finally {
      await checkConnection.end()
    }

    // Phase 4: disconnect everyone; rooms should unload from memory.
    cleanupClients()
    await waitForHealth(
      server1.httpUrl,
      (health) => health.connections === 0 && health.docs === 0 && health.pendingRooms === 0,
      'all rooms to unload after the last disconnect',
    )
    const healthAfterUnload = await getHealth(server1.httpUrl)
    if (healthAfterUnload.saveErrors !== 0) {
      throw new Error(`save errors after unload: ${healthAfterUnload.saveErrors}`)
    }

    // Phase 5: one fresh client reloads a room from MySQL after it was unloaded.
    clients = [openClient(server1.url, publicIds[0], 9999)]
    await waitForSync(clients[0].provider)
    if (clients[0].text.toString() !== expectedTexts.get(publicIds[0])) {
      throw new Error('reloaded room text did not match the persisted text')
    }
    cleanupClients()
    await waitForHealth(
      server1.httpUrl,
      (health) => health.docs === 0 && health.connections === 0 && health.pendingRooms === 0,
      'reloaded room to unload',
    )

    // Phase 6: stop the server, start a fresh instance, and confirm nothing duplicates.
    await server1.server.close()
    server1 = null

    server2 = await startServer(db, logErrors)
    clients = rooms.map((room, index) => openClient(server2.url, room.publicId, index))
    await Promise.all(clients.map((client) => waitForSync(client.provider)))
    for (const client of clients) {
      const text = client.text.toString()
      if (text !== expectedTexts.get(client.publicId)) {
        throw new Error(`room ${client.publicId} text changed after server restart`)
      }
      validateRoomText(text, roomClients[rooms.findIndex((room) => room.publicId === client.publicId)])
    }
    await waitForHealth(
      server2.httpUrl,
      (health) => health.saves === 0 && health.saveErrors === 0 && health.docs === ROOMS,
      'fresh server to load rooms without writing',
    )
    cleanupClients()
    await waitForHealth(
      server2.httpUrl,
      (health) => health.connections === 0 && health.docs === 0 && health.pendingRooms === 0,
      'fresh server to unload rooms',
    )
    await server2.server.close()
    server2 = null

    if (logErrors.length > 0) {
      throw new Error(`server logged errors:\n${logErrors.join('\n')}`)
    }

    const summary = {
      ok: true,
      database: db.database,
      rooms: ROOMS,
      clients: TOTAL_CLIENTS,
      clientsPerRoom: CLIENTS_PER_ROOM,
      rounds: ROUNDS,
      edits: TOTAL_EDITS,
      editingMs,
      convergenceMs,
      healthAfterEdits,
      saveErrors: healthAfterEdits.saveErrors,
      seedSaves,
      editSaves,
      totalSaves: healthAfterEdits.saves,
      updatesPerSave: Number((healthAfterEdits.updates / healthAfterEdits.saves).toFixed(1)),
      persistedRooms: ROOMS,
      restartVerified: true,
    }
    console.log('load test passed')
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    cleanupClients()
    if (server1) await server1.server.close().catch(() => {})
    if (server2) await server2.server.close().catch(() => {})
  }
}

main().catch((error) => {
  console.error(`load test failed: ${error.stack || error.message || error}`)
  process.exit(1)
})
