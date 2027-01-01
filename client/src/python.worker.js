// Pyodide 314 is an ES module, so this worker is a module worker and uses import.
// Keep the version in this import and in PYODIDE_INDEX_URL the same (pinned).
import { loadPyodide } from 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs'

const PYODIDE_INDEX_URL = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/'
const BATCH_LINES = 500
const FLUSH_DELAY_MS = 50

let runtimePromise = null
let activeRunId = null
let pendingLines = []
let flushTimer = null
let lastFlushAt = 0

function formatError(error) {
  if (error && typeof error === 'object' && error.message) return String(error.message)
  return String(error)
}

// Split text into display lines: "a\nb\n" -> ["a", "b"], "\n" -> [""].
function toLines(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

// Send buffered output to the page in one message.
function flushOutput() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (pendingLines.length === 0) return

  const lines = pendingLines
  pendingLines = []
  lastFlushAt = Date.now()
  self.postMessage({ type: 'output', runId: activeRunId, lines })
}

function queueOutput(stream, text) {
  for (const line of toLines(text)) {
    pendingLines.push({ stream, text: line })
    // Python can block the worker's event loop (e.g. a busy loop), so timers may not run.
    // Flush once enough lines pile up OR enough time has passed since the last flush.
    if (pendingLines.length >= BATCH_LINES || Date.now() - lastFlushAt >= FLUSH_DELAY_MS) {
      flushOutput()
    }
  }
  if (pendingLines.length > 0 && flushTimer === null) {
    flushTimer = setTimeout(flushOutput, FLUSH_DELAY_MS)
  }
}

async function startRuntime() {
  const pyodide = await loadPyodide({ indexURL: PYODIDE_INDEX_URL })

  // print() and sys.stderr writes arrive one line at a time.
  pyodide.setStdout({ batched: (text) => queueOutput('stdout', text) })
  pyodide.setStderr({ batched: (text) => queueOutput('stderr', text) })

  // input() cannot wait for a person inside this worker, so fail fast with help.
  pyodide.runPython(`
import builtins

def _blocked_input(*args, **kwargs):
    raise RuntimeError("input() is not supported in this demo yet. Assign values directly in your code instead.")

builtins.input = _blocked_input
`)
  return pyodide
}

function getRuntime() {
  if (!runtimePromise) {
    runtimePromise = startRuntime().catch((error) => {
      runtimePromise = null // let a future Run retry after a load failure
      throw error
    })
  }
  return runtimePromise
}

self.onmessage = async (event) => {
  if (event.data?.type !== 'run') return
  const { runId, code } = event.data
  activeRunId = runId
  pendingLines = []
  lastFlushAt = 0 // let the first line of each run flush right away

  try {
    const pyodide = await getRuntime()
    self.postMessage({ type: 'started', runId })

    // A brand-new dict per run means old variables/functions do not carry over.
    const globals = pyodide.globals.get('dict')()
    globals.set('__name__', '__main__')
    try {
      await pyodide.runPythonAsync(code, { globals, filename: 'main.py' })
    } finally {
      // Partial lines without a newline stay buffered until flushed. fsync makes sure
      // both streams reach the JS handlers before globals are destroyed.
      try {
        pyodide.runPython(
          'import os, sys; sys.stdout.flush(); sys.stderr.flush(); os.fsync(1); os.fsync(2)',
        )
      } catch {
        // Cleanup is best-effort and must not hide the program's own error.
      }
      globals.destroy()
    }
  } catch (error) {
    queueOutput('stderr', formatError(error))
  } finally {
    flushOutput()
    self.postMessage({ type: 'done', runId })
  }
}
