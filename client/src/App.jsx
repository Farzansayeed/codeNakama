import { useEffect, useRef } from 'react'
import PythonEditor from './PythonEditor.jsx'
import { MAX_OUTPUT_LINES, usePythonRunner } from './usePythonRunner.js'

const statusLabels = {
  idle: 'Ready',
  loading: 'Starting Python…',
  running: 'Running…',
}

function App() {
  const editorRef = useRef(null)
  const outputRef = useRef(null)
  const { status, lines, run, stop } = usePythonRunner()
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

export default App
