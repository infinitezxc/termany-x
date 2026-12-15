// CodeMirror stores LF between lines even when the file uses CRLF or CR.
// Compare in the same coordinates or every append replaces almost the whole log.
export function fileReloadChange(doc: string, content: string) {
  const next = content.replace(/\r\n?/g, "\n");
  if (doc === next) return null;
  let from = 0;
  const max = Math.min(doc.length, next.length);
  while (from < max && doc.charCodeAt(from) === next.charCodeAt(from)) from++;
  let end = 0;
  while (
    end < max - from &&
    doc.charCodeAt(doc.length - 1 - end) === next.charCodeAt(next.length - 1 - end)
  ) end++;
  return { from, to: doc.length - end, insert: next.slice(from, next.length - end) };
}
