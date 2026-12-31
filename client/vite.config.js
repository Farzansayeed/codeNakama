import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  worker: {
    // Pyodide is an ES module, so build workers as ES modules too.
    format: 'es',
  },
})
