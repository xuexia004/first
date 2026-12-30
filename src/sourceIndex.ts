/** Locate a line in the selected revision. An issue's line numbers can be stale. */
export function sourceIndex(lines: string[], title: string, body: string, keyword = ''): number {
  if (keyword.trim()) {
    const literal = keyword.trim()
    const exact = lines.findIndex(line => line.includes(literal))
    return exact >= 0 ? exact : lines.findIndex(line => line.toLowerCase().includes(literal.toLowerCase()))
  }
  // Include unquoted command examples. A report can put the correction before the bug.
  for (const [command] of [...body.matchAll(/\\[A-Za-z]+\{[^{}\r\n]{1,180}\}/g)].slice(0, 16)) {
    const index = lines.findIndex(line => line.includes(command))
    if (index >= 0) return index
  }
  // Prefer text actually present in the file over a generic title such as
  // "README typo". Keep the search bounded for long issue templates.
  const quotes = body.matchAll(/^[ \t]*>[ \t]*([^\r\n]+)|`([^`\r\n]+)`/gm)
  let searched = 0
  for (const match of quotes) {
    const quote = (match[1] ?? match[2]).trim().replace(/^`+|`+$/g, '')
    if (quote.length < 5 || quote.length > 240) continue
    const found = lines.findIndex((line) => line.includes(quote))
    if (found >= 0) return found
    if (++searched >= 16) break
  }
  const lower = body.toLowerCase()
  const heading = lines.findIndex((line) => {
    const name = line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1]
    return !!name && name.length >= 4 && lower.includes(name.toLowerCase())
  })
  if (heading >= 0) return heading
  const terms = title.toLowerCase().match(/[a-z_]{4,}/g) ?? []
  return lines.findIndex((line) => terms.some((term) => line.toLowerCase().includes(term)))
}
