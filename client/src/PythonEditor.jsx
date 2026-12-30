import { useEffect, useRef } from 'react'
import { basicSetup, EditorView } from 'codemirror'
import { python } from '@codemirror/lang-python'
import { oneDark } from '@codemirror/theme-one-dark'

// Starting text shown when the page first loads.
const starterCode = `def greet(name):
    print(f"Hello, {name}!")

greet("codeNakama")
`

function PythonEditor() {
  // React will place the editor's DOM inside this div.
  const editorRef = useRef(null)

  useEffect(() => {
    // EditorView is the CodeMirror object that manages the editable area.
    const view = new EditorView({
      doc: starterCode,
      extensions: [
        basicSetup, // line numbers, undo/redo, search, bracket matching, and more
        python(), // Python syntax highlighting and indentation
        oneDark, // dark colour theme
      ],
      parent: editorRef.current,
    })

    // React may mount twice in development, so remove the old view to avoid duplicates.
    return () => view.destroy()
  }, [])

  return <div ref={editorRef} className="editor" />
}

export default PythonEditor
