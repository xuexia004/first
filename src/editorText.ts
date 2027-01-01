// A textarea exposes LF for each line break, even when its value came from a CRLF file.
export function editorText(source: string) {
  return source.replace(/\r\n?/g, '\n')
}

export function restoreLineEndings(original: string, previous: string, value: string, caret = value.length) {
  if (!original.includes('\r') && !previous.includes('\r')) return value
  if (value === editorText(original)) return original

  const breaks = previous.match(/\r\n?|\n/g) ?? []
  const delta = (value.match(/\n/g)?.length ?? 0) - breaks.length
  let first = 0
  if (delta) {
    // Repeated lines can share a prefix beyond the edit. The caret marks the start of the untouched suffix.
    const before = editorText(previous)
    const caretLine = value.slice(0, caret).match(/\n/g)?.length ?? 0
    const limit = caretLine - Math.max(delta, 0)
    for (let i = 0; i < caret && first < limit && before[i] === value[i]; i++) {
      if (before[i] === '\n') first++
    }
  }
  // Only newly inserted breaks inherit a nearby style. Reuse each original break on the other lines.
  const nearby = breaks[first] ?? breaks.at(-1) ?? original.match(/\r\n?|\n/)?.[0] ?? '\n'
  let line = 0
  return value.replace(/\n/g, () => {
    const index = line++
    if (index < first) return breaks[index]
    if (index < first + delta) return nearby
    return breaks[index - delta]
  })
}
