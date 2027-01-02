import { useCallback, useEffect, useRef, useState } from 'react'
import AuthScreen from './AuthScreen.jsx'
import PythonEditor from './PythonEditor.jsx'
import { createRoom, joinRoom, listRooms, logout, me } from './api.js'
import { MAX_OUTPUT_LINES, usePythonRunner } from './usePythonRunner.js'

const statusLabels = {
  idle: 'Ready',
  loading: 'Starting Python…',
  running: 'Running…',
}

function getRoomFromUrl() {
  const room = new URLSearchParams(window.location.search).get('room')?.trim()
  return room || null
}

function formatDate(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

// Accepts a room code or a pasted room link and returns the code, or null.
function parseRoomCode(input) {
  const value = input.trim()
  if (!value) return null
  if (/^https?:\/\//i.test(value) || value.startsWith('/') || value.includes('room=')) {
    try {
      return new URL(value, window.location.origin).searchParams.get('room')?.trim() || null
    } catch {
      return null
    }
  }
  return value
}

function getSaveStatus(connected, saveStatus, connectionError) {
  if (connectionError) return { key: 'error', label: connectionError }
  if (!connected) return { key: 'offline', label: 'Reconnecting…' }
  if (saveStatus === 'saved') return { key: 'saved', label: 'Saved' }
  if (saveStatus === 'saving') return { key: 'saving', label: 'Saving…' }
  if (saveStatus === 'error') return { key: 'error', label: 'Save failed — retrying…' }
  return { key: 'pending', label: 'Connecting…' }
}

function Workspace({ user, room, onBack, onLogout }) {
  const editorRef = useRef(null)
  const outputRef = useRef(null)
  const { status, lines, run, stop } = usePythonRunner()
  const [collab, setCollab] = useState({
    connected: false,
    saveStatus: null,
    connectionError: null,
  })
  const [copyLabel, setCopyLabel] = useState('Copy link')
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  const isBusy = status !== 'idle'
  const isCapped = lines.length === MAX_OUTPUT_LINES
  const save = getSaveStatus(collab.connected, collab.saveStatus, collab.connectionError)

  const handleCollabStatus = useCallback((next) => {
    setCollab((previous) => (
      previous.connected === next.connected
      && previous.saveStatus === next.saveStatus
      && previous.connectionError === next.connectionError
        ? previous
        : next
    ))
  }, [])

  // Keep the newest output line visible while output is arriving.
  useEffect(() => {
    const output = outputRef.current
    if (output) output.scrollTop = output.scrollHeight
  }, [lines])

  function handleRun() {
    run(editorRef.current?.getCode() ?? '')
  }

  async function handleCopyLink() {
    const url = `${window.location.origin}/?room=${encodeURIComponent(room.publicId)}`
    try {
      await navigator.clipboard.writeText(url)
      setCopyLabel('Link copied')
    } catch {
      setCopyLabel('Copy failed')
    }
  }

  async function handleLogout() {
    setLoggingOut(true)
    setLogoutError('')
    try {
      await logout()
      onLogout()
    } catch (error) {
      setLogoutError(error.message)
      setLoggingOut(false)
    }
  }

  return (
    <div className="app">
      <header className="toolbar">
        <button type="button" className="back-button" onClick={onBack}>
          ← Rooms
        </button>
        <button type="button" className="run-button" onClick={handleRun} disabled={isBusy}>
          Run
        </button>
        <button type="button" className="stop-button" onClick={stop} disabled={!isBusy}>
          Stop
        </button>
        <span className={`status status-${status}`} data-status={status}>
          {statusLabels[status]}
        </span>

        <div className="room-area">
          <span className="room-title" title={room.name}>
            {room.name}
          </span>
          <button
            type="button"
            className="share-button"
            onClick={handleCopyLink}
            title="Copy a shareable link to this room"
          >
            {copyLabel}
          </button>
        </div>

        <span className={`save-status save-${save.key}`} data-save-status={save.key} role="status">
          {save.label}
        </span>

        <div className="account-area">
          {logoutError && (
            <span className="toolbar-error" role="alert">
              {logoutError}
            </span>
          )}
          <span className="account-name">
            Signed in as <strong>{user.username}</strong>
          </span>
          <button
            type="button"
            className="logout-button"
            onClick={handleLogout}
            disabled={loggingOut}
          >
            {loggingOut ? 'Logging out…' : 'Log out'}
          </button>
        </div>
      </header>

      <main className="editor-area">
        <PythonEditor
          ref={editorRef}
          roomId={room.publicId}
          cursorName={user.username}
          onStatus={handleCollabStatus}
        />
      </main>

      <section className="output-panel" aria-label="Program output">
        <div className="output-header">
          <span>Output</span>
          {isCapped && (
            <span className="output-note">
              Showing last {MAX_OUTPUT_LINES.toLocaleString('en-US')} lines
            </span>
          )}
        </div>
        <div ref={outputRef} className="output-body" role="log">
          {lines.length === 0 ? (
            <span className="output-empty">Run your code to see output here.</span>
          ) : (
            lines.map((line, index) => (
              <div key={index} className={`output-line output-${line.stream}`}>
                {line.text}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  )
}

function RoomsDashboard({ user, onOpenRoom, onLogout }) {
  const [rooms, setRooms] = useState([])
  const [loadState, setLoadState] = useState('loading')
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  const [roomName, setRoomName] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')

  const [joinValue, setJoinValue] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  const [joinError, setJoinError] = useState('')

  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoadState('loading')
    setLoadError('')
    listRooms()
      .then((data) => {
        if (cancelled) return
        setRooms(data.rooms)
        setLoadState('ready')
      })
      .catch((error) => {
        if (cancelled) return
        if (error.status === 401) {
          onLogout()
          return
        }
        setLoadError(error.message)
        setLoadState('error')
      })
    return () => {
      cancelled = true
    }
  }, [reloadKey, onLogout])

  async function handleCreate(event) {
    event.preventDefault()
    const name = roomName.trim()
    if (!name) {
      setCreateError('Enter a room name.')
      return
    }
    setCreateBusy(true)
    setCreateError('')
    try {
      const data = await createRoom(name)
      onOpenRoom(data.room.publicId)
    } catch (error) {
      if (error.status === 401) {
        onLogout()
        return
      }
      setCreateError(error.message)
      setCreateBusy(false)
    }
  }

  async function handleJoin(event) {
    event.preventDefault()
    const raw = joinValue.trim()
    if (!raw) {
      setJoinError('Paste a room link or enter a room code.')
      return
    }
    const code = parseRoomCode(raw)
    if (!code) {
      setJoinError("That link doesn't contain a room code.")
      return
    }
    setJoinBusy(true)
    setJoinError('')
    try {
      const data = await joinRoom(code)
      onOpenRoom(data.room.publicId)
    } catch (error) {
      if (error.status === 401) {
        onLogout()
        return
      }
      setJoinError(error.message)
      setJoinBusy(false)
    }
  }

  async function handleLogout() {
    setLoggingOut(true)
    setLogoutError('')
    try {
      await logout()
      onLogout()
    } catch (error) {
      setLogoutError(error.message)
      setLoggingOut(false)
    }
  }

  return (
    <main className="dashboard-screen">
      <div className="dashboard-inner">
        <header className="dashboard-header">
          <div>
            <p className="auth-brand">codeNakama</p>
            <h1 className="dashboard-title">Rooms</h1>
          </div>
          <div className="account-area">
            {logoutError && (
              <span className="toolbar-error" role="alert">
                {logoutError}
              </span>
            )}
            <span className="account-name">
              Signed in as <strong>{user.username}</strong>
            </span>
            <button
              type="button"
              className="logout-button"
              onClick={handleLogout}
              disabled={loggingOut}
            >
              {loggingOut ? 'Logging out…' : 'Log out'}
            </button>
          </div>
        </header>

        <div className="dashboard-actions">
          <section className="dashboard-card" aria-labelledby="create-room-heading">
            <h2 id="create-room-heading">Create a room</h2>
            <form className="room-form" onSubmit={handleCreate} noValidate>
              <input
                id="new-room-name"
                aria-label="Room name"
                placeholder="e.g. Lab 3 – sorting"
                maxLength={80}
                value={roomName}
                onChange={(event) => setRoomName(event.target.value)}
                disabled={createBusy}
              />
              <button type="submit" className="primary-button" disabled={createBusy}>
                {createBusy ? 'Creating…' : 'Create room'}
              </button>
            </form>
            {createError && (
              <p className="form-error" role="alert">
                {createError}
              </p>
            )}
          </section>

          <section className="dashboard-card" aria-labelledby="join-room-heading">
            <h2 id="join-room-heading">Join a room</h2>
            <form className="room-form" onSubmit={handleJoin} noValidate>
              <input
                id="join-room-code"
                aria-label="Room link or code"
                placeholder="Paste a room link or enter its code"
                value={joinValue}
                onChange={(event) => setJoinValue(event.target.value)}
                disabled={joinBusy}
              />
              <button type="submit" className="primary-button" disabled={joinBusy}>
                {joinBusy ? 'Joining…' : 'Join'}
              </button>
            </form>
            {joinError && (
              <p className="form-error" role="alert">
                {joinError}
              </p>
            )}
          </section>
        </div>

        <section className="dashboard-card" aria-labelledby="your-rooms-heading">
          <h2 id="your-rooms-heading">Your rooms</h2>
          {loadState === 'loading' && <p className="muted">Loading rooms…</p>}
          {loadState === 'error' && (
            <div className="dashboard-error" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="text-button"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                Try again
              </button>
            </div>
          )}
          {loadState === 'ready' && rooms.length === 0 && (
            <p className="muted">No rooms yet. Create one or join with a link.</p>
          )}
          {loadState === 'ready' && rooms.length > 0 && (
            <ul className="room-list">
              {rooms.map((room) => (
                <li key={room.publicId} className="room-item">
                  <div className="room-info">
                    <a
                      className="room-name"
                      href={`/?room=${encodeURIComponent(room.publicId)}`}
                      onClick={(event) => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey
                          || event.shiftKey || event.altKey) return
                        event.preventDefault()
                        onOpenRoom(room.publicId)
                      }}
                    >
                      {room.name}
                    </a>
                    <span className="room-meta">
                      {room.isOwner ? 'Owned by you' : `Owned by ${room.ownerUsername}`}
                      {' · '}
                      Edited {formatDate(room.lastEdited)}
                    </span>
                  </div>
                  <span className={`room-badge ${room.isOwner ? 'badge-owner' : 'badge-joined'}`}>
                    {room.isOwner ? 'Owner' : 'Joined'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  )
}

function RoomView({ user, roomId, onBack, onLogout }) {
  const [room, setRoom] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setRoom(null)
    setError('')
    joinRoom(roomId)
      .then((data) => {
        if (!cancelled) setRoom(data.room)
      })
      .catch((err) => {
        if (cancelled) return
        if (err.status === 401) {
          onLogout()
          return
        }
        setError(err.message)
      })
    return () => {
      cancelled = true
    }
  }, [roomId, onLogout])

  if (error) {
    return (
      <main className="room-gate">
        <p className="form-error" role="alert">
          {error}
        </p>
        <button type="button" className="primary-button" onClick={onBack}>
          Back to rooms
        </button>
      </main>
    )
  }

  if (!room) {
    return (
      <main className="room-gate">
        <p>Joining room…</p>
      </main>
    )
  }

  // Keyed so a different room or user always gets a fresh editor and Python worker.
  return (
    <Workspace
      key={`${user.id}:${room.publicId}`}
      user={user}
      room={room}
      onBack={onBack}
      onLogout={onLogout}
    />
  )
}

function App() {
  const [checking, setChecking] = useState(true)
  const [user, setUser] = useState(null)
  const [checkError, setCheckError] = useState('')
  const [roomId, setRoomId] = useState(getRoomFromUrl)

  const handleLogout = useCallback(() => setUser(null), [])
  const navigate = useCallback((nextRoomId) => {
    const id = nextRoomId || null
    window.history.pushState({}, '', id ? `/?room=${encodeURIComponent(id)}` : '/')
    setRoomId(id)
  }, [])

  // Ask Flask who is logged in before showing either screen.
  useEffect(() => {
    let cancelled = false
    me()
      .then((data) => {
        if (!cancelled) {
          setUser(data.user)
          setCheckError('')
        }
      })
      .catch((error) => {
        if (!cancelled && error.status !== 401) setCheckError(error.message)
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Keep the room view in step with browser back/forward navigation.
  useEffect(() => {
    const handlePopState = () => setRoomId(getRoomFromUrl())
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  if (checking) {
    return (
      <main className="loading-screen">
        <p>Checking your session…</p>
      </main>
    )
  }

  if (!user) {
    return (
      <AuthScreen
        initialError={checkError}
        onAuthenticated={(nextUser) => {
          setCheckError('')
          setUser(nextUser)
        }}
      />
    )
  }

  if (!roomId) {
    return <RoomsDashboard user={user} onOpenRoom={navigate} onLogout={handleLogout} />
  }

  return (
    <RoomView
      key={`${user.id}:${roomId}`}
      user={user}
      roomId={roomId}
      onBack={() => navigate(null)}
      onLogout={handleLogout}
    />
  )
}

export default App
