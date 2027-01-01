import { useState } from 'react'
import { login, register } from './api.js'

function AuthScreen({ onAuthenticated, initialError = '' }) {
  const [mode, setMode] = useState('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(initialError)
  const [busy, setBusy] = useState(false)
  const isLogin = mode === 'login'

  function switchMode() {
    setMode(isLogin ? 'register' : 'login')
    setPassword('')
    setError('')
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const data = isLogin ? await login(username, password) : await register(username, password)
      onAuthenticated(data.user)
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <main className="auth-screen">
      {/* The server checks the rules too; these forms just send the values. */}
      <form className="auth-card" onSubmit={handleSubmit} noValidate>
        <p className="auth-brand">codeNakama</p>
        <h1>{isLogin ? 'Log in' : 'Create an account'}</h1>

        <div className="auth-field">
          <label htmlFor="auth-username">Username</label>
          <input
            id="auth-username"
            name="username"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            disabled={busy}
          />
        </div>

        <div className="auth-field">
          <label htmlFor="auth-password">Password</label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={isLogin ? 'current-password' : 'new-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
          />
        </div>

        {!isLogin && (
          <p className="auth-hint">
            Username: 3-32 letters, numbers, or underscores. Password: 8-128 characters.
          </p>
        )}

        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}

        <button type="submit" className="auth-submit" disabled={busy}>
          {busy ? 'Please wait…' : isLogin ? 'Log in' : 'Register'}
        </button>

        <p className="auth-switch">
          {isLogin ? 'New here?' : 'Already have an account?'}
          <button type="button" className="link-button" onClick={switchMode} disabled={busy}>
            {isLogin ? 'Register' : 'Log in'}
          </button>
        </p>
      </form>
    </main>
  )
}

export default AuthScreen
