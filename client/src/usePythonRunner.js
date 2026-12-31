import { useCallback, useEffect, useRef, useState } from 'react'

// The output panel only keeps the newest lines so it can never grow forever.
export const MAX_OUTPUT_LINES = 1000
const UI_FLUSH_MS = 50

function trimLines(lines) {
  return lines.length > MAX_OUTPUT_LINES ? lines.slice(-MAX_OUTPUT_LINES) : lines
}

export function usePythonRunner() {
  // status is 'idle' | 'loading' | 'running'
  const [status, setStatus] = useState('idle')
  const [lines, setLines] = useState([])
  const workerRef = useRef(null)
  const runIdRef = useRef(0)
  const pendingRef = useRef([])
  const flushTimerRef = useRef(null)

  // Move buffered lines into React state (and keep only the last 1,000).
  const flushPending = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    if (pendingRef.current.length === 0) return

    const batch = pendingRef.current
    pendingRef.current = []
    setLines((previous) => trimLines(previous.concat(batch)))
  }, [])

  // Output can arrive many times per second; update the page in small batches.
  const queueLines = useCallback(
    (newLines) => {
      if (newLines.length === 0) return
      pendingRef.current = trimLines(pendingRef.current.concat(newLines))
      if (flushTimerRef.current === null) {
        flushTimerRef.current = setTimeout(() => {
          flushTimerRef.current = null
          flushPending()
        }, UI_FLUSH_MS)
      }
    },
    [flushPending],
  )

  const createWorker = useCallback(() => {
    // { type: 'module' } is required because the worker imports pyodide.mjs.
    const worker = new Worker(new URL('./python.worker.js', import.meta.url), {
      type: 'module',
    })

    const fail = (message) => {
      if (workerRef.current !== worker) return
      worker.terminate()
      workerRef.current = null
      runIdRef.current += 1 // ignore anything else this worker sends
      queueLines([
        { stream: 'stderr', text: `Python worker error: ${message || 'failed to start'}` },
      ])
      flushPending()
      setStatus('idle')
    }

    worker.onmessage = (event) => {
      if (workerRef.current !== worker) return
      const data = event.data
      if (data?.runId !== runIdRef.current) return

      if (data.type === 'started') {
        setStatus('running')
      } else if (data.type === 'output') {
        queueLines(data.lines)
      } else if (data.type === 'done') {
        flushPending()
        setStatus('idle')
      }
    }

    worker.onerror = (event) => {
      event.preventDefault()
      fail(event.message)
    }
    worker.onmessageerror = () => fail('could not read a message')

    return worker
  }, [flushPending, queueLines])

  const run = useCallback(
    (code) => {
      // A new run ID makes any late message from an older run irrelevant.
      const runId = ++runIdRef.current
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      pendingRef.current = []
      setLines([])
      setStatus('loading')

      let worker = workerRef.current
      try {
        if (!worker) {
          worker = createWorker()
          workerRef.current = worker
        }
        worker.postMessage({ type: 'run', runId, code })
      } catch (error) {
        // E.g. the browser blocks workers or module workers are unsupported.
        if (worker) worker.terminate()
        workerRef.current = null
        runIdRef.current += 1
        setLines([
          {
            stream: 'stderr',
            text: `Could not start Python worker: ${error?.message || error}`,
          },
        ])
        setStatus('idle')
      }
    },
    [createWorker],
  )

  const stop = useCallback(() => {
    const worker = workerRef.current
    if (!worker) return

    // terminate() kills the worker immediately, even in an infinite Python loop.
    worker.terminate()
    workerRef.current = null
    runIdRef.current += 1
    queueLines([{ stream: 'system', text: 'Stopped.' }])
    flushPending()
    setStatus('idle')
  }, [flushPending, queueLines])

  // Stop the worker and timers when the app unmounts.
  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current)
      if (workerRef.current) {
        workerRef.current.terminate()
        workerRef.current = null
      }
    }
  }, [])

  return { status, lines, run, stop }
}
