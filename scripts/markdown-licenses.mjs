import { existsSync, readFileSync, readdirSync } from 'node:fs'

// Follow the Markdown renderers' runtime dependencies, including nested npm installs.
// React is a peer and already has its own notice in the standalone demo.
export function markdownLicenses() {
  const visited = new Set()
  const notices = new Map()

  function visit(name, roots = ['node_modules']) {
    if (name.startsWith('@types/')) return
    const index = roots.findIndex(root => existsSync(`${root}/${name}/package.json`))
    if (index < 0) throw Error(`Missing Markdown dependency: ${name}`)
    const dir = `${roots[index]}/${name}`
    if (visited.has(dir)) return
    visited.add(dir)

    const pkg = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
    const file = readdirSync(dir).find(f => /^licen[cs]e(\.(txt|md))?$/i.test(f))
    const text = file && readFileSync(dir + '/' + file, 'utf8').trim()
    if (!text) throw Error(`Missing license for ${name}@${pkg.version}`)

    // Share the text only when the entire notice, including copyright, matches.
    if (!notices.has(text)) notices.set(text, new Set())
    notices.get(text).add(`${name}@${pkg.version}`)

    const next = [dir + '/node_modules', ...roots.slice(index)]
    for (const child of Object.keys(pkg.dependencies ?? {}).sort()) visit(child, next)
  }

  visit('react-markdown')
  visit('remark-gfm')
  return Array.from(notices, ([text, names]) => [...names].sort().join('\n') + '\n' + text)
}
