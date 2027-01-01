import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Forward /api to Flask so the browser sees same-origin requests and cookies.
const apiProxy = {
  '/api': {
    target: 'http://127.0.0.1:5000',
    changeOrigin: true,
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Loopback IPv4 so both localhost and 127.0.0.1 work in the browser.
    host: '127.0.0.1',
    proxy: apiProxy,
  },
  preview: {
    host: '127.0.0.1',
    proxy: apiProxy,
  },
  worker: {
    // Pyodide is an ES module, so build workers as ES modules too.
    format: 'es',
  },
})
