import { useEffect, useRef, useState } from 'react'
import AuthScreen from './AuthScreen.jsx'
import PythonEditor from './PythonEditor.jsx'
import { logout, me } from './api.js'
import { MAX_OUTPUT_LINES, usePythonRunner } from './usePythonRunner.js'

const statusLabels = {
  idle: 'Ready',
  loading: 'Starting Python…',
  running: 'Running…',
}

function Workspace({ user, onLogout }) {
  const editorRef = useRef(null)
  const outputRef = useRef(null)
  const { status, lines, run, stop } = usePythonRunner()
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  const isBusy = status !== 'idle'
  const isCapped = lines.length === MAX_OUTPUT_LINES

  // Keep the newest output line visible while output is arriving.
  useEffect(() => {
    const output = outputRef.current
    if (output) output.scrollTop = output.scrollHeight
  }, [lines])

  function handleRun() {
    run(editorRef.current?.getCode() ?? '')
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
        <button type="button" className="run-button" onClick={handleRun} disabled={isBusy}>
          Run
        </button>
        <button type="button" className="stop-button" onClick={stop} disabled={!isBusy}>
          Stop
        </button>
        <span className={`status status-${status}`} data-status={status}>
          {statusLabels[status]}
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
        <PythonEditor ref={editorRef} />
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

function App() {
  const [checking, setChecking] = useState(true)
  const [user, setUser] = useState(null)
  const [checkError, setCheckError] = useState('')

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

  // Keyed so a different user always gets a fresh editor and Python worker.
  return <Workspace key={user.id} user={user} onLogout={() => setUser(null)} />
}

export default App
