import { patchHash } from './verification.ts'
import { evidenceWarning } from './prDraft.ts'

type Binding = { id: string; repo: string; issue: number; baseSha: string }
export type CodexTask = Binding & {
  schema: 'contriblens.codex.task.v1'
  baseBranch: string
  title: string
  prompt: string
  initialPatch?: string
  initialSha256?: string
}
export type CodexResult = Binding & {
  schema: 'contriblens.codex.result.v1'
  patch: string
  patchSha256: string
  paths: string[]
  summary: string
  verification: string
  tests: { command: string; status: 'passed' | 'failed' | 'skipped'; detail: string; stage?: 'baseline' | 'regression' | 'other' }[]
  risks: string[]
  mode: 'codex' | 'manual'
}

const mib = 1024 * 1024
const bytes = (text: string) => new TextEncoder().encode(text).byteLength
const unsafeText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u
const credential = /-----BEGIN [ A-Z]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}/i
const privateName = /^(?:\.git|\.?git~\d+|\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.git-credentials|\.codex|id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials|secrets)\.json)$/i
const windowsDevice = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i

function field(value: unknown, limit: number, optional = false): string {
  if (typeof value !== 'string' || value.length > limit || (!optional && !value.trim()) || unsafeText.test(value))
    throw Error('结果中的文本字段为空、过长或含有非法字符。')
  if (credential.test(value)) throw Error('结果可能包含凭据，请检查并移除。')
  return value
}

function pathName(path: unknown): string {
  if (typeof path !== 'string' || path.length > 1024 || /[\\:*?"<>|\t\r\n]/.test(path) ||
      unsafeText.test(path) || path.split('/').some(part => !part || part !== part.trim() || part.endsWith('.') ||
        privateName.test(part) || windowsDevice.test(part) || /\.(?:pem|key|pfx|p12)$/i.test(part)))
    throw Error('补丁包含不安全或敏感的文件路径。')
  return path
}

// Parse exactly the runner's UTF-8, --no-renames Git format. Consume hunks by
// line count so a line of source resembling a file header stays source text.
function inspectPatch(patch: string) {
  const lines = patch.split('\n')
  const paths: string[] = []
  let i = 0, added = 0, removed = 0
  const invalid = () => Error('补丁格式异常。仅支持普通文本文件的新增、修改和删除。')
  if (lines.pop() !== '' || !lines.length || /\r(?!\n)/.test(patch)) throw invalid()
  while (i < lines.length) {
    const header = lines[i++]
    if (!header.startsWith('diff --git ') || paths.length >= 100) throw invalid()
    const create = /^new file mode 100(?:644|755)$/.test(lines[i])
    const drop = /^deleted file mode 100(?:644|755)$/.test(lines[i])
    if (create || drop) i++
    const index = /^index ([a-f0-9]{4,64})\.\.([a-f0-9]{4,64})( 100(?:644|755))?$/.exec(lines[i++])
    if (!index || (create || drop ? index[3] : !index[3]) ||
        (create && !/^0+$/.test(index[1])) || (drop && !/^0+$/.test(index[2]))) throw invalid()
    const oldName = lines[i++]?.replace(/\t$/, '')
    const newName = lines[i++]?.replace(/\t$/, '')
    if (!oldName || !newName) throw invalid()
    const path = pathName((drop ? oldName : newName).slice(6))
    if (oldName !== (create ? '--- /dev/null' : '--- a/' + path) ||
        newName !== (drop ? '+++ /dev/null' : '+++ b/' + path) ||
        header !== 'diff --git a/' + path + ' b/' + path) throw invalid()
    paths.push(path)

    const start = added + removed
    let oldEnd = 0, newEnd = 0
    while (lines[i]?.startsWith('@@ ')) {
      const hunk = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: [^\n]*)?$/.exec(lines[i++])
      if (!hunk) throw invalid()
      let before = Number(hunk[2] ?? 1), after = Number(hunk[4] ?? 1)
      const oldStart = Number(hunk[1]) - (before ? 1 : 0), newStart = Number(hunk[3]) - (after ? 1 : 0)
      if ((create && (before || oldStart)) || (drop && (after || newStart)) ||
          oldStart < oldEnd || oldStart - oldEnd !== newStart - newEnd) throw invalid()
      oldEnd = oldStart + before
      newEnd = newStart + after
      const prev = added + removed
      while (before || after) {
        const line = lines[i++]
        switch (line?.[0]) {
          case ' ': before--; after--; break
          case '-': before--; removed++; break
          case '+': after--; added++; break
          default: throw invalid()
        }
        if (before < 0 || after < 0) throw invalid()
        if (lines[i] === '\\ No newline at end of file') i++
      }
      if (added + removed === prev) throw invalid()
    }
    if (added + removed === start) throw invalid()
  }
  return { added, removed, paths }
}

export function codexPatchStats(patch: string) {
  const { added, removed } = inspectPatch(patch)
  return { added, removed }
}

export async function parseCodexResult(text: string, task: CodexTask): Promise<CodexResult> {
  if (text.length > 3 * mib || bytes(text) > 3 * mib) throw Error('结果文件不能超过 3 MiB。')
  let d
  try { d = JSON.parse(text) } catch { throw Error('无法解析 Codex 结果 JSON。') }
  if (d?.schema !== 'contriblens.codex.result.v1' || !['codex', 'manual'].includes(d.mode))
    throw Error('不支持的 Codex 结果版本或执行方式。')
  const { id, repo, issue, baseSha } = task
  if (task.schema !== 'contriblens.codex.task.v1' || !/^[0-9a-f]{32}$/.test(id) || !/^[0-9a-f]{40}$/.test(baseSha) ||
      !/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo) ||
      !Number.isSafeInteger(issue) || issue < 1 || issue > 2147483647 ||
      d.id !== id || d.repo !== repo || d.issue !== issue || d.baseSha !== baseSha)
    throw Error('任务编号、仓库、Issue 或基线提交不匹配，请检查结果来源。')
  const patch = field(d.patch, 2 * mib)
  if (bytes(patch) > 2 * mib) throw Error('补丁不能超过 2 MiB。')
  if (await patchHash(patch) !== d.patchSha256) throw Error('补丁 SHA-256 不匹配，请重新收回结果。')
  if (!Array.isArray(d.paths) || !d.paths.length || d.paths.length > 100)
    throw Error('补丁需要包含 1 到 100 个文件。')
  const declared = new Set<string>(d.paths.map(pathName))
  const { paths } = inspectPatch(patch)
  if (paths.length !== d.paths.length || new Set(paths.map(path => path.toLowerCase())).size !== paths.length ||
      paths.some(path => !declared.has(path))) throw Error('文件清单与补丁不一致或包含重复路径。')
  if (!Array.isArray(d.tests) || d.tests.length > 30 || !Array.isArray(d.risks) || d.risks.length > 20)
    throw Error('测试或风险列表格式错误或过长。')
  const tests = d.tests.map((t: CodexResult['tests'][number]) => {
    if (!['passed', 'failed', 'skipped'].includes(t?.status)) throw Error('测试状态无效。')
    if (t.stage !== undefined && !['baseline', 'regression', 'other'].includes(t.stage)) throw Error('测试阶段无效。')
    return { command: field(t.command, 1000), status: t.status, detail: field(t.detail, 2000, true),
      ...(t.stage && { stage: t.stage }) }
  })
  const verification = field(d.verification, 1000, true)
  const warning = evidenceWarning(verification)
  if (warning) throw Error(warning)
  return {
    schema: d.schema, id, repo, issue, baseSha, patch, patchSha256: d.patchSha256, paths, mode: d.mode,
    summary: field(d.summary, 2000), verification, tests, risks: d.risks.map((r: unknown) => field(r, 1000)),
  }
}
