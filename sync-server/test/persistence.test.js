import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import * as Y from 'yjs'
import WebSocket from 'ws'
import { WebsocketProvider } from 'y-websocket'
import { createSyncServer } from '../src/server.js'

const quietLogger = { error: () => {} }

class FakeStore {
  constructor(rooms = []) {
    this.rooms = new Map()
    this.loadCalls = []
    this.saveCalls = []
    this.loadDelayMs = 0
    this.saveDelayMs = 0
    this.failLoads = false
    this.failSaves = false
    this.closed = false
    for (const room of rooms) this.rooms.set(room.publicId, { roomId: room.roomId, state: room.state ?? null })
  }

  async loadState(publicId) {
    this.loadCalls.push(publicId)
    if (this.loadDelayMs) await delay(this.loadDelayMs)
    if (this.failLoads) throw new Error('database unavailable')
    const room = this.rooms.get(publicId)
    if (!room) return null
    return { roomId: room.roomId, state: room.state === null ? null : Buffer.from(room.state) }
  }

  async saveState(roomId, state) {
    this.saveCalls.push({ roomId, state: Buffer.from(state), at: Date.now() })
    if (this.saveDelayMs) await delay(this.saveDelayMs)
    if (this.failSaves) throw new Error('database unavailable')
    for (const room of this.rooms.values()) {
      if (room.roomId === roomId) {
        room.state = Buffer.from(state)
        return
      }
    }
    throw new Error('unknown room id')
  }

  async close() {
    this.closed = true
  }

  stateText(publicId) {
    const room = this.rooms.get(publicId)
    if (!room || room.state === null) return null
    const doc = new Y.Doc()
    Y.applyUpdate(doc, room.state)
    const text = doc.getText('code').toString()
    doc.destroy()
    return text
  }
}

function roomName(tag) {
  const base = `test-${tag}-`
  return base.padEnd(16, 'x').slice(0, 16)
}

function encodeTextState(text) {
  const doc = new Y.Doc()
  doc.getText('code').insert(0, text)
  const update = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return update
}

async function waitFor(check, message, { timeout = 3000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(interval)
  }
  throw new Error(`Timed out waiting for ${message}`)
}

async function startServer(store, options = {}) {
  const server = createSyncServer({
    store,
    host: '127.0.0.1',
    port: 0,
    saveDebounceMs: 30,
    saveMaxDelayMs: 120,
    retryBaseMs: 30,
    retryMaxMs: 120,
    logger: quietLogger,
    ...options,
  })
  const address = await server.listen()
  return { server, url: `ws://127.0.0.1:${address.port}` }
}

function openClient(url, name) {
  const doc = new Y.Doc()
  const provider = new WebsocketProvider(url, name, doc, {
    disableBc: true,
    WebSocketPolyfill: WebSocket,
    maxBackoffTime: 40,
  })
  return { doc, provider, text: doc.getText('code') }
}

async function waitForSync(provider, timeout = 2000) {
  if (provider.synced) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for sync')), timeout)
    const onSync = (isSynced) => {
      if (!isSynced) return
      clearTimeout(timer)
      provider.off('sync', onSync)
      resolve()
    }
    provider.on('sync', onSync)
  })
}

function closeClient(client) {
  client.provider.destroy()
  client.doc.destroy()
}

function serverSaveStatus(provider) {
  let status = null
  for (const state of provider.awareness.getStates().values()) {
    if (state && typeof state.saveStatus === 'string') status = state.saveStatus
  }
  return status
}

async function waitForSaveStatus(provider, expected, message = `save status ${expected}`) {
  await waitFor(() => serverSaveStatus(provider) === expected, message)
}

test('new room seeds once, saves edits, and restart restores without duplicating code', async () => {
  const publicId = roomName('seed')
  const store = new FakeStore([{ publicId, roomId: 1 }])
  const { server, url } = await startServer(store)
  const client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    assert.match(client.text.toString(), /^def greet\(name\):/)
    await waitForSaveStatus(client.provider, 'saved', 'seed saved')
    assert.equal(store.loadCalls.length, 1)

    client.text.insert(client.text.length, '# kept edit\n')
    await waitForSaveStatus(client.provider, 'saving', 'saving after edit')
    await waitForSaveStatus(client.provider, 'saved', 'saved after edit')
    assert.match(store.stateText(publicId), /# kept edit/)

    closeClient(client)
    await waitFor(() => server.docs.size === 0, 'document unload')
    assert.equal((await (await fetch(`${url.replace('ws', 'http')}/health`)).json()).pendingRooms, 0)
  } finally {
    closeClient(client)
    await server.close()
  }
  assert.equal(store.closed, true)
  store.closed = false

  const restarted = await startServer(store)
  const second = openClient(restarted.url, publicId)
  try {
    await waitForSync(second.provider)
    const text = second.text.toString()
    assert.equal(text.match(/def greet\(name\):/g).length, 1)
    assert.match(text, /# kept edit/)
    await waitForSaveStatus(second.provider, 'saved', 'saved loaded state')
  } finally {
    closeClient(second)
    await restarted.server.close()
  }
})

test('crash before first save reseeds deterministically and merges without duplicates', async () => {
  const publicId = roomName('dedupe')
  const store = new FakeStore([{ publicId, roomId: 1 }])
  store.failSaves = true
  const first = await startServer(store, { saveDebounceMs: 5000, saveMaxDelayMs: 10000 })
  const doc = new Y.Doc()
  const provider1 = new WebsocketProvider(first.url, publicId, doc, {
    disableBc: true,
    WebSocketPolyfill: WebSocket,
    maxBackoffTime: 40,
  })
  try {
    await waitForSync(provider1)
    assert.match(doc.getText('code').toString(), /^def greet\(name\):/)
    provider1.destroy()
    await first.server.close()
    assert.equal(store.stateText(publicId), null)
  } finally {
    provider1.destroy()
  }

  store.failSaves = false
  const second = await startServer(store)
  const provider2 = new WebsocketProvider(second.url, publicId, doc, {
    disableBc: true,
    WebSocketPolyfill: WebSocket,
    maxBackoffTime: 40,
  })
  try {
    await waitForSync(provider2)
    await waitFor(() => {
      const text = doc.getText('code').toString()
      return text.match(/def greet\(name\):/g)?.length === 1
    }, 'deduped starter code', { timeout: 1000 })
    await waitForSaveStatus(provider2, 'saved', 'reseed saved')
    assert.equal(store.stateText(publicId).match(/def greet\(name\):/g).length, 1)
  } finally {
    provider2.destroy()
    doc.destroy()
    await second.server.close()
  }
})

test('slow load blocks first sync until saved state is applied and is shared by concurrent clients', async () => {
  const publicId = roomName('slow')
  const saved = encodeTextState('persisted = 42\n')
  const store = new FakeStore([{ publicId, roomId: 7, state: saved }])
  store.loadDelayMs = 150
  const { server, url } = await startServer(store)
  const clients = []
  try {
    const started = Date.now()
    const raws = await Promise.all([
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${url}/${publicId}`)
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      }),
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${url}/${publicId}`)
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      }),
    ])
    raws.forEach((ws) => ws.close())
    assert.ok(Date.now() - started >= 130, 'upgrade waited for load')
    assert.equal(store.loadCalls.length, 1, 'concurrent first connections share one load')
    await waitFor(() => server.docs.size === 0, 'raw connections unloaded')

    const client = openClient(url, publicId)
    clients.push(client)
    await waitForSync(client.provider)
    assert.equal(client.text.toString(), 'persisted = 42\n')
    assert.equal(server.docs.size, 1)
  } finally {
    clients.forEach(closeClient)
    await server.close()
  }
})

test('unknown rooms get 404 and load failures get 503 without seeding', async () => {
  const missing = roomName('missing')
  const broken = roomName('broken')
  const store = new FakeStore([{ publicId: broken, roomId: 2 }])
  store.failLoads = true
  const { server, url } = await startServer(store)
  try {
    const statusFor = (publicId) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`${url}/${publicId}`)
      ws.once('unexpected-response', (_request, response) => resolve(response.statusCode))
      ws.once('open', () => reject(new Error('unexpected open')))
      ws.once('error', () => {})
    })
    assert.equal(await statusFor(broken), 503)
    assert.equal(await statusFor(missing), 503)
    store.failLoads = false

    assert.equal(await statusFor(missing), 404)
    assert.equal(server.docs.size, 0)
    assert.equal(store.saveCalls.length, 0)
    assert.equal(store.rooms.get(broken).state, null)

    const client = openClient(url, broken)
    try {
      await waitForSync(client.provider)
      assert.match(client.text.toString(), /^def greet\(name\):/)
    } finally {
      closeClient(client)
    }
  } finally {
    await server.close()
  }
})

test('debounce coalesces bursts and hard max delay saves while typing continues', async () => {
  const publicId = roomName('debounce')
  const store = new FakeStore([{ publicId, roomId: 3 }])
  const { server, url } = await startServer(store, { saveDebounceMs: 80, saveMaxDelayMs: 220 })
  const client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    await waitForSaveStatus(client.provider, 'saved', 'seed saved')
    const baseline = store.saveCalls.length

    for (let i = 0; i < 6; i += 1) {
      client.text.insert(client.text.length, `${i}`)
      await delay(20)
    }
    await waitForSaveStatus(client.provider, 'saving', 'saving during burst')
    await waitForSaveStatus(client.provider, 'saved', 'saved after burst')
    assert.equal(store.saveCalls.length - baseline, 1, 'burst coalesced into one save')
    assert.ok(client.text.toString().endsWith('012345'))

    const beforeTyping = store.saveCalls.length
    const started = Date.now()
    let savedWhileTyping = false
    for (let i = 0; i < 16; i += 1) {
      client.text.insert(client.text.length, '.')
      await delay(25)
      if (store.saveCalls.length > beforeTyping) savedWhileTyping = true
    }
    assert.ok(savedWhileTyping, 'hard max delay triggered a save during continuous edits')
    assert.ok(Date.now() - started >= 180)
    await waitForSaveStatus(client.provider, 'saved', 'saved after continuous edits')
    assert.ok(store.saveCalls.length - beforeTyping <= 4, 'saves stay far below edit count')
    assert.ok(client.text.toString().endsWith('................'))
  } finally {
    closeClient(client)
    await server.close()
  }
})

test('failed saves retry with backoff, show error, and never show saved until the database recovers', async () => {
  const publicId = roomName('retry')
  const store = new FakeStore([{ publicId, roomId: 4 }])
  const { server, url } = await startServer(store)
  const client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    await waitForSaveStatus(client.provider, 'saved', 'seed saved')
    store.failSaves = true
    client.text.insert(client.text.length, '# retry me\n')
    await waitForSaveStatus(client.provider, 'error', 'error status while DB down')
    const failedAt = store.saveCalls.length
    await waitFor(() => store.saveCalls.length > failedAt, 'retry attempt')
    assert.equal(serverSaveStatus(client.provider), 'error')
    await delay(90)
    assert.notEqual(serverSaveStatus(client.provider), 'saved')
    assert.ok(server.stats.saveErrors >= 2, 'retries counted')

    store.failSaves = false
    await waitForSaveStatus(client.provider, 'saved', 'saved after recovery')
    assert.match(store.stateText(publicId), /# retry me/)
    assert.equal(serverSaveStatus(client.provider), 'saved')
  } finally {
    closeClient(client)
    await server.close()
  }
})

test('failed final save keeps latest state for reconnects and persists it when the database returns', async () => {
  const publicId = roomName('final')
  const store = new FakeStore([{ publicId, roomId: 5, state: encodeTextState('old state\n') }])
  const { server, url } = await startServer(store)
  let client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    assert.equal(client.text.toString(), 'old state\n')
    await waitForSaveStatus(client.provider, 'saved', 'loaded saved')

    store.failSaves = true
    client.text.insert(client.text.length, 'LATEST\n')
    closeClient(client)
    client = null
    await waitFor(() => store.saveCalls.some((call) => {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, call.state)
      const text = doc.getText('code').toString()
      doc.destroy()
      return text.includes('LATEST')
    }), 'failed final save snapshot')
    await waitFor(() => server.stats.saveErrors >= 1, 'final save failure recorded')
    await waitFor(() => server.docs.size === 0, 'doc unloaded after failure')
    assert.ok(!store.stateText(publicId).includes('LATEST'), 'database still has stale copy')

    const loadsBeforeReconnect = store.loadCalls.length
    client = openClient(url, publicId)
    await waitForSync(client.provider)
    assert.match(client.text.toString(), /LATEST/)
    assert.equal(store.loadCalls.length, loadsBeforeReconnect, 'reconnect used memory snapshot, not stale DB')
    await waitForSaveStatus(client.provider, 'saving', 'reconnected snapshot saving')
    assert.equal(serverSaveStatus(client.provider), 'saving')

    store.failSaves = false
    await waitForSaveStatus(client.provider, 'saved', 'saved once database returns')
    assert.match(store.stateText(publicId), /LATEST/)
    assert.doesNotMatch(store.stateText(publicId), /LATEST.*LATEST/s)
  } finally {
    if (client) closeClient(client)
    await server.close()
  }

  const restarted = await startServer(store)
  const fresh = openClient(restarted.url, publicId)
  try {
    await waitForSync(fresh.provider)
    assert.match(fresh.text.toString(), /LATEST/)
  } finally {
    closeClient(fresh)
    await restarted.server.close()
  }
})

test('last disconnect unloads the room and shutdown flushes dirty documents', async () => {
  const publicId = roomName('shutdown')
  const store = new FakeStore([{ publicId, roomId: 6 }])
  const { server, url } = await startServer(store, { saveDebounceMs: 300, saveMaxDelayMs: 600 })
  const client = openClient(url, publicId)
  let closed = false
  try {
    await waitForSync(client.provider)
    await waitForSaveStatus(client.provider, 'saved', 'seed saved')
    client.text.insert(client.text.length, '# flushed on shutdown\n')
    await waitForSaveStatus(client.provider, 'saving', 'edit reached server')
    assert.doesNotMatch(store.stateText(publicId), /# flushed on shutdown/)
    await server.close()
    closed = true
    assert.equal(store.closed, true)
    assert.match(store.stateText(publicId), /# flushed on shutdown/)
  } finally {
    closeClient(client)
    if (!closed) await server.close()
  }

  store.closed = false
  const restarted = await startServer(store, { saveDebounceMs: 20, saveMaxDelayMs: 60 })
  const second = openClient(restarted.url, publicId)
  try {
    await waitForSync(second.provider)
    assert.match(second.text.toString(), /# flushed on shutdown/)
    closeClient(second)
    await waitFor(() => restarted.server.docs.size === 0, 'unload after last disconnect')
    const health = await (await fetch(`${restarted.url.replace('ws', 'http')}/health`)).json()
    assert.equal(health.docs, 0)
    assert.equal(health.connections, 0)
    assert.equal(health.pendingRooms, 0)
  } finally {
    await restarted.server.close()
  }
})

test('health reports live metrics', async () => {
  const publicId = roomName('health')
  const store = new FakeStore([{ publicId, roomId: 8 }])
  const { server, url } = await startServer(store)
  const client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    await waitForSaveStatus(client.provider, 'saved', 'saved')
    client.text.insert(client.text.length, 'x')
    const healthUrl = `${url.replace('ws', 'http')}/health`
    await waitFor(async () => {
      const health = await (await fetch(healthUrl)).json()
      return health.saves >= 2 && health.updates >= 1
    }, 'second save counted')
    await waitForSaveStatus(client.provider, 'saved', 'saved edit')
    const health = await (await fetch(healthUrl)).json()
    assert.equal(health.ok, true)
    assert.equal(health.connections, 1)
    assert.equal(health.docs, 1)
    assert.equal(health.saveErrors, 0)
    assert.ok(health.saves >= 2)
    assert.ok(health.updates >= 1)
  } finally {
    closeClient(client)
    await server.close()
  }
})

test('a snapshot queued during an in-flight save is written next and never overwritten by the older one', async () => {
  const publicId = roomName('order')
  const store = new FakeStore([{ publicId, roomId: 10 }])
  const { server, url } = await startServer(store, { saveDebounceMs: 20, saveMaxDelayMs: 60 })
  const client = openClient(url, publicId)
  try {
    await waitForSync(client.provider)
    await waitForSaveStatus(client.provider, 'saved', 'seed saved')
    store.saveCalls = []
    store.saveDelayMs = 120

    client.text.insert(client.text.length, 'ONE\n')
    await waitFor(() => store.saveCalls.length === 1, 'first write started')
    client.text.insert(client.text.length, 'TWO\n')
    await waitForSaveStatus(client.provider, 'saved', 'latest snapshot saved')
    await delay(150)

    assert.ok(store.saveCalls.length >= 2, 'second snapshot written after the first')
    const decode = (call) => {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, call.state)
      const text = doc.getText('code').toString()
      doc.destroy()
      return text
    }
    assert.doesNotMatch(decode(store.saveCalls[0]), /TWO/)
    const finalText = store.stateText(publicId)
    assert.equal(finalText.match(/ONE/g).length, 1)
    assert.equal(finalText.match(/TWO/g).length, 1)
    assert.match(finalText, /ONE\nTWO\n/)
    assert.equal(serverSaveStatus(client.provider), 'saved')
  } finally {
    closeClient(client)
    await server.close()
  }
})
