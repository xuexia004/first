// Check the actual delivery directory, including public/ files copied by Vite.
// Diagnostics include the filename and rule only. Never print snippets or matched values.
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, basename } from 'node:path'

const signatures = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['GitHub credential', /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/],
  ['provider credential', /\b(?:AKIA[0-9A-Z]{16}|AIza[\w-]{35}|sk-(?:proj-|ant-)?[\w-]{24,})/],
  ['database DSN', /(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s/:]+:[^\s@]+@/i],
  [
    'literal secret',
    /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|password|private[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i,
  ],
]
const values = Object.entries(process.env)
  .filter(
    ([name, value]) =>
      /^(?:APP_DB_PASSWORD|POSTGRES_PASSWORD|DATABASE_URL|GITHUB_CLIENT_SECRET|GH_TOKEN|GITHUB_TOKEN|.+_API_KEY)$/.test(
        name,
      ) && value.length >= 8,
  )
  .map(([, value]) => value)

let count = 0
function fail(path, reason) {
  console.error('Unsafe frontend file (%s): %s', reason, path)
  process.exitCode = 1
}
function check(path) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return fail(path, 'symlink')
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) check(join(path, name))
    return
  }
  if (/^(?:\.env(?:\..*)?|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx|map|db|sqlite|sql)$/i.test(basename(path)))
    return fail(path, 'private file or source map')
  const data = readFileSync(path, 'utf8')
  for (const [rule, pattern] of signatures) if (pattern.test(data)) fail(path, rule)
  if (values.some((secret) => data.includes(secret))) fail(path, 'server configuration value')
  count++
}
const inputs = process.argv.slice(2)
if (!inputs.length) throw new Error('Specify at least one frontend file or directory')
for (const path of inputs) check(path)
if (!process.exitCode) console.log('Checked %d frontend files for credential leaks.', count)
