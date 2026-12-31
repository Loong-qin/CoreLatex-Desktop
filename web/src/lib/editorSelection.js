// Read selection coordinates from one CodeMirror state at send time. The
// selection badge can outlive a tab switch or a document replacement.
export function activeCodeView(editor, runtime) {
  return editor.activeFile && runtime.projectId === editor.projectId && runtime.filePath === editor.activeFile
    ? runtime.view : null;
}

// Offsets are zero-based UTF-16 indices with an exclusive end. Display
// positions use the same one-based lines and columns as the status bar.
export function documentPosition(doc, offset) {
  const line = doc.lineAt(offset);
  return { line: line.number, column: offset - line.from + 1 };
}

export function primaryRange({ doc, selection }) {
  const { from, to } = selection.main;
  return from === to ? null : { from, to, start: documentPosition(doc, from), end: documentPosition(doc, to) };
}

export function selectedSource(view, file) {
  const range = view && primaryRange(view.state);
  if (!range) return null;
  const { from, to, start, end } = range;
  return { file, from, to, startLine: start.line, endLine: end.line, text: view.state.sliceDoc(from, to) };
}
