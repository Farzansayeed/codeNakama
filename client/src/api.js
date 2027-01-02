// Small JSON helper. Cookies are same-origin because Vite proxies /api to Flask.
async function request(path, { method = 'GET', body } = {}) {
  const options = {
    method,
    credentials: 'same-origin',
    headers: {},
  }

  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }

  let response
  try {
    response = await fetch(path, options)
  } catch {
    const error = new Error('Could not reach the server. Is the Flask server running?')
    error.status = 0
    throw error
  }

  let data = null
  try {
    data = await response.json()
  } catch {
    // Leave data as null if a proxy or server sends a non-JSON error page.
  }

  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status}).`)
    error.status = response.status
    throw error
  }

  return data
}

export function register(username, password) {
  return request('/api/register', { method: 'POST', body: { username, password } })
}

export function login(username, password) {
  return request('/api/login', { method: 'POST', body: { username, password } })
}

export function logout() {
  return request('/api/logout', { method: 'POST' })
}

export function me() {
  return request('/api/me')
}

export function listRooms() {
  return request('/api/rooms')
}

export function createRoom(name) {
  return request('/api/rooms', { method: 'POST', body: { name } })
}

export function joinRoom(publicId) {
  return request('/api/rooms/join', { method: 'POST', body: { publicId } })
}

export function getRoomToken(publicId) {
  return request('/api/rooms/ws-token', { method: 'POST', body: { publicId } })
}
