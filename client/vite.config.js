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
    proxy: apiProxy,
  },
  preview: {
    proxy: apiProxy,
  },
  worker: {
    // Pyodide is an ES module, so build workers as ES modules too.
    format: 'es',
  },
})
