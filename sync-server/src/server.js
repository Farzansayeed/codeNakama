import { existsSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import mysql from 'mysql2/promise'
import WebSocket, { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import {
  docs,
  getYDoc,
  setPersistence,
  setupWSConnection,
} from '@y/websocket-server/utils'
import { verifyWsToken } from './ws-token.js'

const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url))
const PUBLIC_ID_PATTERN = /^[A-Za-z0-9_-]{16}$/
const WS_TOKEN_SECRET_MIN_LENGTH = 32
const WS_TOKEN_SECRET_PLACEHOLDER = 'replace-with-a-shared-ws-token-secret'

function validateTokenSecret(secret, label) {
  if (typeof secret !== 'string' || secret.length < WS_TOKEN_SECRET_MIN_LENGTH) {
    throw new Error(`${label} must be a string of at least ${WS_TOKEN_SECRET_MIN_LENGTH} characters`)
  }
  if (secret === WS_TOKEN_SECRET_PLACEHOLDER) {
    throw new Error(`${label} must not be the example placeholder`)
  }
}

function validateAllowedOrigins(origins, label) {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error(`${label} must be a non-empty list of browser origins`)
  }
  for (const origin of origins) {
    if (typeof origin !== 'string') {
      throw new Error(`${label} entries must be strings`)
    }
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      throw new Error(`${label} entry is not a valid origin: ${origin}`)
    }
    if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(
        `${label} entry must be an origin only (scheme, host, optional port, no trailing slash): ${origin}`,
      )
    }
  }
}

// Starting text inserted only when a room has no saved state row yet.
const starterCode = `def greet(name):
    print(f"Hello, {name}!")

greet("codeNakama")
`

// A temporary doc with a fixed clientID keeps the seed's Yjs item IDs stable.
const seedUpdate = (() => {
  const seedDoc = new Y.Doc()
  seedDoc.clientID = 0
  seedDoc.getText('code').insert(0, starterCode)
  const update = Y.encodeStateAsUpdate(seedDoc)
  seedDoc.destroy()
  return update
})()

export function createMysqlStore({
  host,
  port,
  user,
  password,
  database,
  poolSize = 10,
  connectTimeoutMs = 5000,
}) {
  const pool = mysql.createPool({
    host,
    port,
    user,
    password,
    database,
    waitForConnections: true,
    connectionLimit: poolSize,
    maxIdle: poolSize,
    idleTimeout: 60000,
    enableKeepAlive: true,
    charset: 'utf8mb4',
    connectTimeout: connectTimeoutMs,
  })

  return {
    async loadState(publicId) {
      const [rows] = await pool.execute(
        'SELECT r.id, s.state FROM rooms r '
        + 'LEFT JOIN room_states s ON s.room_id = r.id '
        + 'WHERE r.public_id = ?',
        [publicId],
      )
      if (rows.length === 0) return null
      const row = rows[0]
      return {
        roomId: row.id,
        state: row.state === null ? null : Buffer.from(row.state),
      }
    },

    async saveState(roomId, state) {
      await pool.execute(
        'INSERT INTO room_states (room_id, state) VALUES (?, ?) AS new '
        + 'ON DUPLICATE KEY UPDATE state = new.state, updated_at = CURRENT_TIMESTAMP(3)',
        [roomId, state],
      )
    },

    async close() {
      await pool.end()
    },
  }
}

export function createSyncServer({
  store,
  tokenSecret,
  allowedOrigins,
  host = 'localhost',
  port = 1234,
  saveDebounceMs = 1000,
  saveMaxDelayMs = 5000,
  retryBaseMs = 1000,
  retryMaxMs = 30000,
  shutdownTimeoutMs = 1000,
  logger = console,
} = {}) {
  if (!store) throw new Error('createSyncServer requires a store')
  validateTokenSecret(tokenSecret, 'tokenSecret')
  validateAllowedOrigins(allowedOrigins, 'allowedOrigins')
  if (saveMaxDelayMs < saveDebounceMs) {
    throw new Error('saveMaxDelayMs must be at least saveDebounceMs')
  }
  const allowedOriginSet = new Set(allowedOrigins)

  // docName -> { roomId, state, fromPending } waiting for bindState.
  const preloaded = new Map()
  // docName -> Promise of one in-progress store.loadState call.
  const loading = new Map()
  // docName -> per-room save coordinator.
  const roomStates = new Map()
  // WSSharedDoc -> local persistence state.
  const docMeta = new WeakMap()
  const stats = {
    updates: 0,
    saves: 0,
    saveErrors: 0,
    loadErrors: 0,
  }
  let shuttingDown = false
  let closePromise = null

  function getDocName(rawUrl) {
    try {
      const pathname = new URL(rawUrl || '', 'http://localhost').pathname
      const name = pathname.startsWith('/') ? pathname.slice(1) : ''
      return PUBLIC_ID_PATTERN.test(name) ? name : null
    } catch {
      return null
    }
  }

  function rejectUpgrade(socket, status) {
    const reasons = {
      400: 'Bad Request',
      401: 'Unauthorized',
      403: 'Forbidden',
      404: 'Not Found',
      503: 'Service Unavailable',
    }
    const reason = reasons[status] || 'Bad Request'
    if (socket.destroyed) return
    socket.on('error', () => {})
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }

  function authorizeUpgrade(request, docName) {
    const origin = request.headers.origin
    if (typeof origin !== 'string' || !allowedOriginSet.has(origin)) return 403
    let token = null
    try {
      const url = new URL(request.url || '', 'http://localhost')
      const tokens = url.searchParams.getAll('token')
      token = tokens.length === 1 ? tokens[0] : null
    } catch {
      token = null
    }
    if (!verifyWsToken(token, { secret: tokenSecret, room: docName })) return 401
    return 0
  }

  function createRoomState(roomId) {
    return {
      roomId,
      pending: null,
      writing: false,
      inFlight: null,
      retryTimer: null,
      retryDelayMs: retryBaseMs,
      tokenSeq: 0,
      waiters: [],
    }
  }

  function clearDocTimers(meta) {
    clearTimeout(meta.debounceTimer)
    clearTimeout(meta.maxTimer)
    meta.debounceTimer = null
    meta.maxTimer = null
  }

  function settleWaiters(room, token) {
    room.waiters = room.waiters.filter((waiter) => {
      if (waiter.token > token) return true
      waiter.resolve()
      return false
    })
  }

  function cleanupRoomIfIdle(docName, room) {
    if (room.writing || room.pending || room.retryTimer) return
    if (roomStates.get(docName) !== room) return
    const resident = docs.get(docName)
    const meta = resident ? docMeta.get(resident) : null
    if (resident && meta && !meta.unloading) return
    roomStates.delete(docName)
  }

  function updateStatus(doc, meta, status) {
    if (!meta || meta.unloading || meta.status === status) return
    meta.status = status
    // WSSharedDoc starts with local state null, so setLocalStateField would be ignored.
    doc.awareness.setLocalState({ saveStatus: status })
  }

  function scheduleDocSave(docName, doc, meta, room) {
    if (meta.unloading) return
    clearTimeout(meta.debounceTimer)
    meta.debounceTimer = setTimeout(() => {
      meta.debounceTimer = null
      triggerScheduledSave(docName, doc, meta, room)
    }, saveDebounceMs)
    if (!meta.maxTimer) {
      meta.maxTimer = setTimeout(() => {
        meta.maxTimer = null
        triggerScheduledSave(docName, doc, meta, room)
      }, saveMaxDelayMs)
    }
  }

  function triggerScheduledSave(docName, doc, meta, room) {
    if (meta.unloading) return
    clearDocTimers(meta)
    if (!meta.dirty) return
    queueSnapshot(docName, doc, meta, room)
  }

  function queueSnapshot(docName, doc, meta, room) {
    const state = Y.encodeStateAsUpdate(doc)
    const token = ++room.tokenSeq
    room.pending = { state, token, doc, docVersion: meta ? meta.version : null }
    if (meta) updateStatus(doc, meta, 'saving')
    kick(room, docName)
  }

  function kick(room, docName) {
    if (room.writing || !room.pending) return
    if (room.retryTimer) {
      clearTimeout(room.retryTimer)
      room.retryTimer = null
    }
    room.writing = true
    const item = room.pending
    room.inFlight = runAttempt(room, docName, item)
  }

  async function runAttempt(room, docName, item) {
    let success = false
    try {
      await store.saveState(room.roomId, Buffer.from(item.state))
      success = true
      stats.saves += 1
      if (room.pending === item) {
        room.pending = null
        const meta = item.doc  ? docMeta.get(item.doc) : null
        if (item.doc && meta && !meta.unloading && docs.get(docName) === item.doc) {
          if (meta.version === item.docVersion) {
            meta.dirty = false
            updateStatus(item.doc, meta, 'saved')
          }
        }
      }
      room.retryDelayMs = retryBaseMs
    } catch (error) {
      stats.saveErrors += 1
      logger.error(`failed to save room ${docName}:`, error?.message || error)
      const meta = item.doc ? docMeta.get(item.doc) : null
      if (item.doc && meta && !meta.unloading && docs.get(docName) === item.doc) {
        updateStatus(item.doc, meta, 'error')
      }
      if (!shuttingDown && !room.retryTimer) {
        const backoff = room.retryDelayMs
        room.retryDelayMs = Math.min(room.retryDelayMs * 2, retryMaxMs)
        room.retryTimer = setTimeout(() => {
          room.retryTimer = null
          kick(room, docName)
        }, backoff)
      }
    } finally {
      room.writing = false
      room.inFlight = null
      settleWaiters(room, item.token)
      if (success && room.pending) {
        kick(room, docName)
      } else {
        cleanupRoomIfIdle(docName, room)
      }
    }
  }

  function handleUpdate(docName, doc, meta, room) {
    if (meta.unloading) return
    stats.updates += 1
    meta.dirty = true
    meta.version += 1
    updateStatus(doc, meta, 'saving')
    scheduleDocSave(docName, doc, meta, room)
  }

  function bindState(docName, doc) {
    const entry = preloaded.get(docName)
    preloaded.delete(docName)
    if (!entry) throw new Error(`No preloaded state for room ${docName}`)

    let room = roomStates.get(docName)
    if (!room) {
      room = createRoomState(entry.roomId)
      roomStates.set(docName, room)
    }
    if (entry.state !== null) {
      Y.applyUpdate(doc, entry.state)
    } else {
      Y.applyUpdate(doc, seedUpdate)
    }

    const meta = {
      docName,
      room,
      roomId: entry.roomId,
      version: 0,
      dirty: false,
      unloading: false,
      debounceTimer: null,
      maxTimer: null,
      status: null,
    }
    docMeta.set(doc, meta)
    doc.on('update', () => handleUpdate(docName, doc, meta, room))

    if (entry.state === null || entry.fromPending) {
      meta.dirty = true
      meta.version = 1
      updateStatus(doc, meta, 'saving')
      scheduleDocSave(docName, doc, meta, room)
    } else {
      updateStatus(doc, meta, 'saved')
    }
  }

  function writeState(docName, doc) {
    try {
      const meta = docMeta.get(doc)
      if (meta?.unloading) return Promise.resolve()
      const room = (meta && meta.room) || roomStates.get(docName)
      if (!room) return Promise.resolve()
      if (meta) {
        meta.unloading = true
        clearDocTimers(meta)
      }
      if (!meta?.dirty && !room.pending && !room.writing) {
        cleanupRoomIfIdle(docName, room)
        return Promise.resolve()
      }

      const token = ++room.tokenSeq
      room.pending = {
        state: Y.encodeStateAsUpdate(doc),
        token,
        doc,
        docVersion: meta ? meta.version : null,
      }
      const done = new Promise((resolve) => {
        room.waiters.push({ token, resolve })
      })
      kick(room, docName)
      return done
    } catch (error) {
      logger.error(`failed to snapshot room ${docName}:`, error?.message || error)
      return Promise.resolve()
    }
  }

  setPersistence({
    bindState: (docName, doc) => bindState(docName, doc),
    writeState: (docName, doc) => writeState(docName, doc),
  })

  async function prepareDoc(docName) {
    if (docs.has(docName)) return { ok: true, entry: null }
    let room = roomStates.get(docName)
    if (room?.pending) {
      return {
        ok: true,
        entry: { roomId: room.roomId, state: room.pending.state, fromPending: true },
      }
    }

    let loadPromise = loading.get(docName)
    if (!loadPromise) {
      loadPromise = Promise.resolve()
        .then(() => store.loadState(docName))
        .then(
          (loaded) => ({ loaded }),
          (error) => ({ error }),
        )
      loading.set(docName, loadPromise)
      loadPromise.finally(() => {
        if (loading.get(docName) === loadPromise) loading.delete(docName)
      })
    }

    const result = await loadPromise
    if (result.error) {
      stats.loadErrors += 1
      logger.error(`failed to load room ${docName}:`, result.error?.message || result.error)
      return { ok: false, status: 503 }
    }
    const loaded = result.loaded
    if (loaded === null || loaded === undefined) return { ok: false, status: 404 }
    if (docs.has(docName)) return { ok: true, entry: null }

    room = roomStates.get(docName)
    if (room?.pending) {
      return {
        ok: true,
        entry: { roomId: room.roomId, state: room.pending.state, fromPending: true },
      }
    }
    return {
      ok: true,
      entry: {
        roomId: loaded.roomId,
        state: loaded.state === null || loaded.state === undefined
          ? null
          : new Uint8Array(loaded.state),
        fromPending: false,
      },
    }
  }

  const httpServer = http.createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/health') {
      let pendingRooms = 0
      for (const room of roomStates.values()) {
        if (room.pending) pendingRooms += 1
      }
      let dirtyDocs = 0
      for (const doc of docs.values()) {
        const meta = docMeta.get(doc)
        if (meta?.dirty && !meta.unloading) dirtyDocs += 1
      }
      const body = JSON.stringify({
        ok: true,
        connections: wss.clients.size,
        docs: docs.size,
        pendingRooms,
        dirtyDocs,
        updates: stats.updates,
        saves: stats.saves,
        saveErrors: stats.saveErrors,
      })
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(body)
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/plain' })
    response.end('okay')
  })

  const wss = new WebSocketServer({ noServer: true })

  function completeUpgrade(docName, request, socket, head) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, docName)
    })
  }

  async function handleUpgradeWithLoad(docName, request, socket, head) {
    const prepared = await prepareDoc(docName)
    if (shuttingDown) {
      rejectUpgrade(socket, 503)
      return
    }
    if (!prepared.ok) {
      rejectUpgrade(socket, prepared.status)
      return
    }
    if (socket.destroyed) return

    let entry = prepared.entry
    if (docs.has(docName)) {
      entry = null
    } else {
      const pendingRoom = roomStates.get(docName)
      if (pendingRoom?.pending) {
        entry = { roomId: pendingRoom.roomId, state: pendingRoom.pending.state, fromPending: true }
      }
    }

    if (entry) preloaded.set(docName, entry)
    try {
      completeUpgrade(docName, request, socket, head)
    } finally {
      if (entry && preloaded.get(docName) === entry) preloaded.delete(docName)
    }
  }

  httpServer.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {})
    if (shuttingDown) {
      rejectUpgrade(socket, 503)
      return
    }
    const docName = getDocName(request.url)
    if (!docName) {
      rejectUpgrade(socket, 404)
      return
    }
    const rejectedStatus = authorizeUpgrade(request, docName)
    if (rejectedStatus) {
      rejectUpgrade(socket, rejectedStatus)
      return
    }
    if (docs.has(docName)) {
      try {
        completeUpgrade(docName, request, socket, head)
      } catch (error) {
        logger.error(`failed to upgrade room ${docName}:`, error?.message || error)
        socket.destroy()
      }
      return
    }
    handleUpgradeWithLoad(docName, request, socket, head).catch((error) => {
      logger.error(`failed to prepare room ${docName}:`, error?.message || error)
      rejectUpgrade(socket, 503)
    })
  })

  wss.on('connection', (ws, request, docName) => {
    try {
      setupWSConnection(ws, request, { docName })
    } catch (error) {
      logger.error(`failed to start room ${docName}:`, error?.message || error)
      try {
        ws.close(1011, 'Room initialization failed')
      } catch {
        // The socket is already gone.
      }
    }
  })

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        httpServer.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        httpServer.removeListener('error', onError)
        resolve(httpServer.address())
      }
      httpServer.once('error', onError)
      httpServer.once('listening', onListening)
      httpServer.listen(port, host)
    })
  }

  async function flushRoomsForShutdown() {
    const work = []
    for (const [docName, room] of roomStates) {
      if (room.retryTimer) {
        clearTimeout(room.retryTimer)
        room.retryTimer = null
      }
      if (room.pending) work.push(flushRoomForShutdown(docName, room))
    }
    await Promise.allSettled(work)
  }

  async function flushRoomForShutdown(docName, room) {
    let attempts = 0
    while (room.pending && attempts < 5) {
      attempts += 1
      if (room.writing) {
        const item = room.pending
        const flight = room.inFlight
        if (flight) await flight
        if (room.pending === item && !room.writing) break
        continue
      }
      const item = room.pending
      kick(room, docName)
      if (room.inFlight) await room.inFlight
      if (room.pending === item) break
    }
  }

  function closeHttpServer() {
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        httpServer.close(finish)
      } catch {
        finish()
      }
      httpServer.closeAllConnections?.()
      const timer = setTimeout(finish, 500)
      timer.unref?.()
    })
  }

  async function close() {
    if (closePromise) return closePromise
    closePromise = (async () => {
      shuttingDown = true
      for (const ws of wss.clients) {
        try {
          ws.terminate()
        } catch {
          // Already closed.
        }
      }

      const deadline = Date.now() + shutdownTimeoutMs
      while (Date.now() < deadline) {
        const ownedDocs = [...docs.values()].some((doc) => docMeta.has(doc))
        if (wss.clients.size === 0 && !ownedDocs) break
        await delay(10)
      }

      // If a socket did not close in time, still capture its dirty resident doc.
      for (const [docName, doc] of [...docs]) {
        const meta = docMeta.get(doc)
        if (!meta || meta.unloading) continue
        meta.unloading = true
        clearDocTimers(meta)
        const room = meta.room
        if (meta.dirty || room.pending) {
          room.pending = {
            state: Y.encodeStateAsUpdate(doc),
            token: ++room.tokenSeq,
            doc,
            docVersion: meta.version,
          }
        }
        docs.delete(docName)
      }

      await Promise.race([
        flushRoomsForShutdown(),
        delay(Math.max(shutdownTimeoutMs, 1000) * 2),
      ])

      for (const ws of wss.clients) {
        try {
          ws.terminate()
        } catch {
          // Already closed.
        }
      }
      try {
        wss.close()
      } catch {
        // Server already closed.
      }
      await closeHttpServer()
      try {
        await store.close()
      } catch (error) {
        logger.error('failed to close store:', error?.message || error)
      }
      preloaded.clear()
      loading.clear()
      roomStates.clear()
    })()
    return closePromise
  }

  return {
    httpServer,
    wss,
    docs,
    roomStates,
    stats,
    listen,
    close,
  }
}

function loadEnvFile() {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE)
}

export function readConfig(env = process.env) {
  const required = ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_NAME', 'DB_PASSWORD']
  const missing = required.filter((name) => !String(env[name] ?? '').trim())
  if (missing.length > 0) {
    throw new Error(
      'Missing required setting(s) in sync-server/.env: '
      + `${missing.join(', ')}. Copy sync-server/.env.example to sync-server/.env and fill it in.`,
    )
  }

  const parsePort = (name, value, fallback) => {
    const number = value === undefined || value === '' ? fallback : Number(value)
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      throw new Error(`${name} must be a number from 1 to 65535.`)
    }
    return number
  }

  const poolSize = env.DB_POOL_SIZE === undefined || env.DB_POOL_SIZE === ''
    ? 10
    : Number(env.DB_POOL_SIZE)
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 100) {
    throw new Error('DB_POOL_SIZE must be a number from 1 to 100.')
  }

  const tokenSecret = String(env.WS_TOKEN_SECRET ?? '').trim()
  if (!tokenSecret) {
    throw new Error(
      'Missing required setting WS_TOKEN_SECRET in sync-server/.env. '
      + 'Use the same value as server/.env.',
    )
  }
  validateTokenSecret(tokenSecret, 'WS_TOKEN_SECRET')

  const originsRaw = String(env.ALLOWED_ORIGINS ?? '').trim()
  if (!originsRaw) {
    throw new Error(
      'Missing required setting ALLOWED_ORIGINS in sync-server/.env. '
      + 'List the browser origins allowed to connect, comma-separated, without trailing slashes.',
    )
  }
  const allowedOrigins = originsRaw.split(',').map((origin) => origin.trim()).filter(Boolean)
  validateAllowedOrigins(allowedOrigins, 'ALLOWED_ORIGINS')

  return {
    host: env.HOST || 'localhost',
    port: parsePort('PORT', env.PORT, 1234),
    tokenSecret,
    allowedOrigins,
    db: {
      host: env.DB_HOST,
      port: parsePort('DB_PORT', env.DB_PORT),
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      database: env.DB_NAME,
      poolSize,
    },
  }
}

async function main() {
  loadEnvFile()
  const config = readConfig()
  const store = createMysqlStore(config.db)
  const server = createSyncServer({
    store,
    host: config.host,
    port: config.port,
    tokenSecret: config.tokenSecret,
    allowedOrigins: config.allowedOrigins,
  })
  await server.listen()
  console.log(`sync server running at ws://${config.host}:${config.port}`)

  let stopping = false
  const stop = async (signal) => {
    if (stopping) return
    stopping = true
    console.log(`received ${signal}, shutting down`)
    try {
      await server.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => { stop('SIGINT') })
  process.on('SIGTERM', () => { stop('SIGTERM') })
}

const isDirectRun = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
