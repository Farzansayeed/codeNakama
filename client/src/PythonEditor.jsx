import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { basicSetup } from 'codemirror'
import { Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { python } from '@codemirror/lang-python'
import { oneDark } from '@codemirror/theme-one-dark'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import { getRoomToken } from './api.js'

// Where the sync-server is running (override with VITE_WS_URL if needed).
const SERVER_URL = import.meta.env.VITE_WS_URL || 'ws://localhost:1234'
const RECONNECT_MIN_DELAY_MS = 500
const RECONNECT_MAX_DELAY_MS = 5000

function getConnectionErrorLabel(status) {
  if (status === 401) return 'Session expired'
  if (status === 403) return 'No room access'
  if (status === 404) return 'Room not found'
  return null
}

// Colours other tabs use to draw this user's cursor and selection.
const userColors = [
  { color: '#30bced', light: '#30bced33' },
  { color: '#6eeb83', light: '#6eeb8333' },
  { color: '#ffbc42', light: '#ffbc4233' },
  { color: '#ecd444', light: '#ecd44433' },
  { color: '#ee6352', light: '#ee635233' },
  { color: '#9ac2c9', light: '#9ac2c933' },
  { color: '#8acb88', light: '#8acb8833' },
  { color: '#1be7ff', light: '#1be7ff33' },
]

function getDisplayName(cursorName) {
  const name = cursorName?.trim() || new URLSearchParams(window.location.search).get('name')?.trim()
  return name || 'Guest'
}

const PythonEditor = forwardRef(function PythonEditor({ roomId, cursorName, onStatus }, ref) {
  // React will place the editor's DOM inside this div.
  const editorRef = useRef(null)
  // The live CodeMirror view, so App can read the code when Run is clicked.
  const viewRef = useRef(null)
  // Keep the latest callback without reconnecting when it changes.
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus

  useImperativeHandle(
    ref,
    () => ({
      getCode: () => viewRef.current?.state.doc.toString() ?? '',
    }),
    [],
  )

  useEffect(() => {
    // React StrictMode runs setup → cleanup → setup once in development.
    // Waiting one tick lets the discarded setup cancel before it opens a socket.
    let cleanup = () => {}
    const timer = setTimeout(() => {
      // A Y.Doc is one shared document; 'code' is the shared text inside it.
      const ydoc = new Y.Doc()
      const ytext = ydoc.getText('code')

      // The provider starts disconnected; each connect first fetches a fresh room token.
      const provider = new WebsocketProvider(SERVER_URL, roomId, ydoc, {
        disableBc: true, // send updates through sync-server, not directly between tabs
        connect: false,
        // Our reconnect controller fetches a new token first, so stop y-websocket retries.
        shouldReconnect: () => false,
      })
      // Awareness shares small per-user info (name and colour) for cursors.
      const picked = userColors[Math.floor(Math.random() * userColors.length)]
      provider.awareness.setLocalStateField('user', {
        name: getDisplayName(cursorName),
        ...picked,
      })

      let disposed = false
      let reconnectTimer = null
      let reconnectDelayMs = RECONNECT_MIN_DELAY_MS
      let tokenFetchInFlight = false
      let connectionError = null

      // The server publishes save progress as an awareness field on its own state.
      function reportStatus() {
        let saveStatus = null
        for (const state of provider.awareness.getStates().values()) {
          if (state && typeof state.saveStatus === 'string') saveStatus = state.saveStatus
        }
        onStatusRef.current?.({
          connected: provider.wsconnected,
          saveStatus,
          connectionError,
        })
      }

      function clearReconnectTimer() {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }

      function scheduleReconnect() {
        if (disposed || reconnectTimer !== null || tokenFetchInFlight) return
        const delay = reconnectDelayMs
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS)
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          attemptConnect()
        }, delay)
      }

      async function attemptConnect() {
        if (disposed || tokenFetchInFlight) return
        if (provider.ws !== null || provider.wsconnected) return
        tokenFetchInFlight = true
        clearReconnectTimer()
        let shouldRetry = false
        try {
          const { token } = await getRoomToken(roomId)
          if (disposed) return
          connectionError = null
          provider.params = { token }
          provider.shouldConnect = true
          provider.connect()
        } catch (error) {
          if (disposed) return
          const label = getConnectionErrorLabel(error.status)
          if (label) {
            connectionError = label
            provider.shouldConnect = false
          } else {
            shouldRetry = true
          }
        } finally {
          tokenFetchInFlight = false
        }
        if (disposed) return
        if (shouldRetry) scheduleReconnect()
        reportStatus()
      }

      function handleConnectionClose() {
        if (disposed) return
        provider.shouldConnect = false
        scheduleReconnect()
        reportStatus()
      }

      function handleSync(isSynced) {
        if (isSynced) reconnectDelayMs = RECONNECT_MIN_DELAY_MS
      }

      provider.on('status', reportStatus)
      provider.on('connection-close', handleConnectionClose)
      provider.on('sync', handleSync)
      provider.awareness.on('change', reportStatus)
      reportStatus()
      attemptConnect()

      // UndoManager records only this tab's edits, not edits from other tabs.
      const undoManager = new Y.UndoManager(ytext)

      // EditorView is the CodeMirror object that manages the editable area.
      const view = new EditorView({
        // Start from whatever is already in the shared text (server sync fills it).
        doc: ytext.toString(),
        extensions: [
          basicSetup, // line numbers, search, bracket matching, and more
          python(), // Python syntax highlighting and indentation
          oneDark, // dark colour theme
          // Connect CodeMirror to the shared text and show other users' cursors.
          // Awareness states without a cursor (like the server's saveStatus) are ignored.
          yCollab(ytext, provider.awareness, { undoManager }),
          // Send Ctrl/Cmd+Z and redo to Yjs instead of CodeMirror's own history.
          Prec.highest(keymap.of(yUndoManagerKeymap)),
        ],
        parent: editorRef.current,
      })
      viewRef.current = view

      // Remove the old editor and connection when the component unmounts.
      cleanup = () => {
        disposed = true
        clearReconnectTimer()
        viewRef.current = null
        provider.off('status', reportStatus)
        provider.off('connection-close', handleConnectionClose)
        provider.off('sync', handleSync)
        provider.awareness.off('change', reportStatus)
        view.destroy()
        provider.destroy()
        undoManager.destroy()
        ydoc.destroy()
      }
    }, 0)

    return () => {
      clearTimeout(timer)
      cleanup()
    }
  }, [roomId, cursorName])

  return <div ref={editorRef} className="editor" />
})

export default PythonEditor
