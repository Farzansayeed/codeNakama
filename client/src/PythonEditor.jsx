import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { basicSetup } from 'codemirror'
import { Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { python } from '@codemirror/lang-python'
import { oneDark } from '@codemirror/theme-one-dark'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'

// Where the sync-server is running (override with VITE_WS_URL if needed).
const SERVER_URL = import.meta.env.VITE_WS_URL || 'ws://localhost:1234'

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

// Read the room from the URL, e.g. /?room=demo. Missing means "main".
function getRoomName() {
  const room = new URLSearchParams(window.location.search).get('room')
  return room?.trim() || 'main'
}

// A random display name and colour for this tab (?name=Alice overrides the name).
function getUser() {
  const name = new URLSearchParams(window.location.search).get('name')?.trim()
  const picked = userColors[Math.floor(Math.random() * userColors.length)]
  return {
    name: name || `Guest ${Math.floor(1000 + Math.random() * 9000)}`,
    ...picked,
  }
}

const PythonEditor = forwardRef(function PythonEditor(_props, ref) {
  // React will place the editor's DOM inside this div.
  const editorRef = useRef(null)
  // The live CodeMirror view, so App can read the code when Run is clicked.
  const viewRef = useRef(null)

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

      // The provider keeps this Y.Doc in sync with the room on sync-server.
      const provider = new WebsocketProvider(SERVER_URL, getRoomName(), ydoc, {
        disableBc: true, // send updates through sync-server, not directly between tabs
      })
      // Awareness shares small per-user info (name and colour) for cursors.
      provider.awareness.setLocalStateField('user', getUser())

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
          yCollab(ytext, provider.awareness, { undoManager }),
          // Send Ctrl/Cmd+Z and redo to Yjs instead of CodeMirror's own history.
          Prec.highest(keymap.of(yUndoManagerKeymap)),
        ],
        parent: editorRef.current,
      })
      viewRef.current = view

      // Remove the old editor and connection when the component unmounts.
      cleanup = () => {
        viewRef.current = null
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
  }, [])

  return <div ref={editorRef} className="editor" />
})

export default PythonEditor
