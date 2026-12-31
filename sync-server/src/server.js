import http from 'node:http'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import {
  setContentInitializor,
  setupWSConnection,
} from '@y/websocket-server/utils'

const host = process.env.HOST || 'localhost'
const port = Number(process.env.PORT || 1234)

// Starting text inserted into every new room's shared document.
const starterCode = `def greet(name):
    print(f"Hello, {name}!")

greet("codeNakama")
`

// Runs once when the server creates a room's document.
setContentInitializor((doc) => {
  // Seed from a temporary doc with a fixed clientID so the seed always has
  // the same Yjs item IDs. If the server restarts while a tab is still open,
  // that tab reconnects with the old seed; identical IDs let Yjs deduplicate
  // them instead of showing the starter code twice.
  const seedDoc = new Y.Doc()
  seedDoc.clientID = 0
  seedDoc.getText('code').insert(0, starterCode)
  const seedUpdate = Y.encodeStateAsUpdate(seedDoc)
  seedDoc.destroy()

  Y.applyUpdate(doc, seedUpdate)
  return Promise.resolve()
})

// Plain HTTP response for browsers or health checks that hit the port.
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/plain' })
  response.end('okay')
})

// noServer lets us attach the WebSocket upgrade handler to our HTTP server.
const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request)
  })
})

// Each WebSocket connection joins the room named in its URL path.
wss.on('connection', (ws, request) => {
  setupWSConnection(ws, request)
})

server.listen(port, host, () => {
  console.log(`sync server running at ws://${host}:${port}`)
})
