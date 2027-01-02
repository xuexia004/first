import type { Work } from './workflow'
import type { Issue } from './types'

export function downloadName(issue: Pick<Issue, 'repo' | 'number'>, ref: string | undefined, ext: 'md' | 'patch', digest?: string) {
  const ownerRepo = issue.repo.replace(/[^A-Za-z0-9_.-]/g, '-')
  const revision = ref?.match(/^[0-9a-f]{7,40}$/i)?.[0].slice(0, 12) || 'snapshot'
  const suffix = digest?.match(/^[a-f0-9]{64}$/i) ? '-' + digest.slice(0, 10) : ''
  return `${ownerRepo}-issue-${issue.number}-${revision}${suffix}.${ext}`
}

type Assertion = { name: string; passed: boolean }
type Result = { exitCode: number; passed: boolean; output: string; assertions?: Assertion[] }

export async function patchHash(patch: string) {
  if (!crypto.subtle) throw Error('请通过本机或 HTTPS 地址校验补丁。')
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(patch))
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

// Check the recorded output as well as the flag: early v1/v2 records could
// report success with every unittest case skipped. Keep the raw text intact.
function testGap(output: string) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  const node = /^(?:#|ℹ)\s+tests\s+(\d+)\s*$/m.exec(text)
  if (node?.[1] === '0') return 'empty'
  if (node && /^(?:#|ℹ)\s+pass\s+0\s*$/m.test(text)) return 'skipped'
  if (/\b(?:Ran 0 tests|no tests ran|collected 0 items)\b/i.test(text)) return 'empty'
  if (/^(?:=+ )?\d+ skipped(?:, \d+ warnings?)? in [\d.]+s(?: =+)?\s*$/m.test(text) &&
      !/\b[1-9]\d* passed\b/.test(text)) return 'skipped'
  const runs = [...text.matchAll(/\bRan (\d+) tests?\b[^\r\n]{0,80}?\s+OK\b(?:[ \t]*\(([^)\r\n]*)\))?/g)]
  if (runs.length && runs.every(([, count, stats]) => /\bskipped=(\d+)\b/.exec(stats ?? '')?.[1] === count))
    return 'skipped'
}

export function importedTestGap(work: Work) {
  if ((work.origin === 'docker' || work.origin === 'local') && work.exits?.after === 0)
    return testGap(work.after ?? '')
}

// Open-source logs may contain arbitrary text, paths, credentials or Markdown.
// Render only fixed phrases, allowlisted commands and bounded numeric counters.
function publicCommand(command: string) {
  if (/^(?:python3?(?: -B)? -m unittest discover(?: -s tests)?(?: -v)?|(?:python3?(?: -B)? -m )?pytest(?: -[qv])?|node --test|npm test)$/.test(command))
    return 'Ran `' + command + '` on both revisions.'
  const script = /^(python3?(?: -B)?) (?:'[^'\r\n]+\.py'|[^' \r\n]+\.py)$/.exec(command)
  if (script) return 'Ran the same Python script on both revisions with `' + script[1] + '`.'
  return 'Ran the same check on both revisions.'
}

function runFacts(text: string) {
  const facts: string[] = []
  const checks = /^Independent JSON checks: (\d{1,7})\/(\d{1,7})\s*$/m.exec(text)
  if (checks && +checks[2] > 0 && +checks[1] <= +checks[2])
    facts.push(checks[1] + '/' + checks[2] + ' independent JSON checks passed')
  const unit = /^Ran (\d{1,7}) tests?(?: in [\d.]+s)?\s+(OK|FAILED)(?: \(([^)\r\n]{1,120})\))?\s*$/m.exec(text)
  if (unit) {
    const counts = [...(unit[3] ?? '').matchAll(/\b(skipped|errors|failures|expected failures|unexpected successes)=(\d{1,7})\b/g)]
    const stats = counts.map(([, key, count]) => count + ' ' + key)
    facts.push('The unittest suite ran ' + unit[1] + (+unit[1] === 1 ? ' test' : ' tests') +
      ' (' + [unit[2], ...stats].join(', ') + ')')
  }
  const pytest = /^(?:=+ )?(\d{1,7} (?:passed|failed|errors?|skipped|warnings?|xfailed|xpassed|deselected)(?:, \d{1,7} (?:passed|failed|errors?|skipped|warnings?|xfailed|xpassed|deselected)){0,8}) in [\d.]+s(?: =+)?\s*$/m.exec(text)
  if (pytest) facts.push('Pytest reported ' + pytest[1])
  const total = /^(?:#|ℹ) tests (\d{1,7})\s*$/m.exec(text)
  const pass = /^(?:#|ℹ) pass (\d{1,7})\s*$/m.exec(text)
  if (total && pass && +pass[1] <= +total[1]) {
    const skipped = /^(?:#|ℹ) skipped ([1-9]\d{0,6})\s*$/m.exec(text)
    facts.push(pass[1] + '/' + total[1] + ' Node tests passed' + (skipped ? ' (' + skipped[1] + ' skipped)' : ''))
  }
  return facts
}

export function verificationSummary(work: Work) {
  const exits = work.exits
  if (!exits || !Number.isSafeInteger(exits.before) || work.outcome !== 'pass' || importedTestGap(work) ||
      !['docker', 'local'].includes(work.origin ?? '') || exits.after !== 0) return
  const clean = (text = '') => text.replace(/\x1b\[[0-9;]*m/g, '')
  const before = clean(work.before)
  const after = clean(work.after)
  const baseline = runFacts(before)
  const result = runFacts(after)
  const error = /\b(JSONDecodeError|AssertionError|ValueError|TypeError|KeyError|SyntaxError|ModuleNotFoundError|ImportError|ReferenceError|UnicodeDecodeError)\b/.exec(before)
  if (exits.before !== 0 && error) {
    baseline.unshift(/\bJSONDecodeError:?\s+Unexpected UTF-8 BOM\b/.test(before)
      ? 'The JSON decoder reported an unexpected UTF-8 BOM (JSONDecodeError)' : 'The run reported ' + error[1])
  } else if (/^✗ /m.test(before)) baseline.unshift('A required assertion failed')
  return [
    publicCommand(work.command ?? ''),
    ['The baseline returned exit code ' + exits.before, ...baseline].join('. ') + '.',
    ['The patched revision passed (exit code 0)', ...result].join('. ') + '.',
  ].join('\n\n')
}

export async function parseRun(raw: string, work: Work): Promise<Partial<Work>> {
  let d
  try { d = JSON.parse(raw) } catch { throw Error('无法解析回归记录。') }
  if (!work.ref || !work.check?.patch || ![1, 2].includes(d?.version) || d.commit !== work.ref)
    throw Error('基线提交不一致，请使用选定提交重新验证。')
  const digest = await patchHash(work.check.patch)
  if (digest !== d.patchSha256) throw Error('补丁与回归记录不一致，请重新运行。')
  const local = d.version === 2
  const runs: Result[] = [d.baseline, d.result]
  if (typeof d.command !== 'string' || !d.command.trim() || runs.some(r =>
    !r || typeof r.passed !== 'boolean' || !Number.isSafeInteger(r.exitCode) ||
    typeof r.output !== 'string' || (r.passed && r.exitCode !== 0) ||
    (local && (!Array.isArray(r.assertions) || !r.assertions.length)) ||
    (r.assertions !== undefined && (!Array.isArray(r.assertions) || r.assertions.some(a =>
      !a || typeof a.name !== 'string' || !a.name.trim() || typeof a.passed !== 'boolean' ||
      (r.passed && !a.passed))))))
    throw Error('验证记录格式或断言结果不一致。')
  if (local && JSON.stringify(runs[0].assertions!.map(a => a.name)) !== JSON.stringify(runs[1].assertions!.map(a => a.name)))
    throw Error('前后两次验证的断言不一致。')
  const describe = (r: Result) => ['Exit ' + r.exitCode,
    ...(r.assertions ?? []).map(a => (a.passed ? '✓ ' : '✗ ') + a.name), r.output].join('\n')
  return {
    command: d.command, origin: local ? 'local' : 'docker',
    exits: { before: runs[0].exitCode, after: runs[1].exitCode },
    runVersion: (work.runVersion ?? 0) + 1, publicVerification: undefined,
    before: describe(runs[0]), after: describe(runs[1]),
    outcome: runs[1].exitCode === 0 && testGap(runs[1].output) ? undefined : runs[1].passed ? 'pass' : 'fail',
  }
}
