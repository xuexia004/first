import { patchHash } from './verification.ts'
import type { CodexWork } from './codexTask.ts'
import type { Check, Work, WorkFile, Source } from './workflow'

export function webPatch(file: WorkFile, diff: string, git: boolean) {
  if (!git) return diff
  const { path, fileChange } = file
  const head = 'diff --git a/' + path + ' b/' + path + '\n'
  const mode = fileChange?.endsWith('-x') ? '100755\n' : '100644\n'
  const hunks = diff.slice(diff.indexOf('\n@@') + 1)
  if (fileChange?.startsWith('add'))
    return head + 'new file mode ' + mode + '--- /dev/null\n+++ b/' + path + '\n' + hunks
  if (fileChange?.startsWith('delete') && file.edited === '')
    return head + 'deleted file mode ' + mode + '--- a/' + path + '\n+++ /dev/null\n' + hunks
  return head + diff
}

export async function handoff(task: CodexWork['task'], work: Work, check?: Check): Promise<CodexWork> {
  const { summary, command, before, after, origin, outcome, publicVerification, previousRun, exits, fixesIssue, branch, ref } = work
  const prior = { summary, command, before, after, origin, outcome, publicVerification, previousRun, exits, fixesIssue,
    branch, ref, check: work.check }
  if (check) {
    if (!check.patch || work.ref !== task.baseSha) throw Error('修改与任务基线不匹配，请重新检查。')
    if (check.checks.some(c => c.name.includes('敏感信息') && !c.passed) ||
        /-----BEGIN [ A-Z]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}/i.test(check.patch))
      throw Error('修改疑似包含凭据，已停止移交。')
    task = { ...task, initialPatch: check.patch, initialSha256: await patchHash(check.patch),
      prompt: task.prompt + '\n\n工作区已应用网页中的未提交修改。先审阅差异，在此基础上继续。保留已有改动，不要重复应用补丁。' }
  }
  if (new TextEncoder().encode(JSON.stringify(task)).length > 4 * 1024 * 1024)
    throw Error('任务资料超过 4 MiB，请拆分改动。')
  return { task, prior, updatedAt: task.context.updatedAt }
}

// Result format and file boundaries have already passed parseCodexResult.
// Resolve every hunk against the pinned original. Never silently shift a hunk.
function applyHunks(original: string, lines: string[]) {
  const source = original.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let cursor = 0
  const result: string[] = []
  const mismatch = () => Error('原文件与返回的差异不一致，已保留外部补丁。')
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]
    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? /.exec(line)
      if (!match) throw mismatch()
      const start = Number(match[1]) - (match[2] === '0' ? 0 : 1)
      if (start < cursor || start > source.length) throw mismatch()
      result.push(source.slice(cursor, start).join(''))
      cursor = start
      continue
    }
    if (![' ', '+', '-'].includes(line[0])) throw mismatch()
    let text = line.slice(1)
    if (lines[n + 1] === '\\ No newline at end of file') n++
    else text += '\n'
    if (line[0] !== '+' && source[cursor++] !== text) throw mismatch()
    if (line[0] !== '-') result.push(text)
  }
  return result.join('') + source.slice(cursor).join('')
}

export async function resumeWeb(work: Work, load: (path: string, ref: string) => Promise<Source>) {
  const patch = work.check?.patch
  const c = work.codex
  if (!patch || !c?.report || work.ref !== c.task.baseSha || await patchHash(patch) !== c.report.patchSha256)
    throw Error('补丁或基线已变化，请重新核实。')
  const chunks = patch.slice(0, -1).split(/\n(?=diff --git )/)
  if (chunks.length !== c.report.paths.length || chunks.length > 8)
    throw Error('网页一次最多编辑 8 个文件。请下载补丁，或在本机继续。')
  const files: WorkFile[] = []
  for (const [i, path] of c.report.paths.entries()) {
    const lines = chunks[i].split('\n')
    if (lines[0] !== 'diff --git a/' + path + ' b/' + path) throw Error('返回的文件顺序不一致。')
    const add = lines[1].startsWith('new file mode ')
    const drop = lines[1].startsWith('deleted file mode ')
    const exec = lines[1].endsWith('100755')
    const source = add ? { path, content: '', url: '' } : await load(path, c.task.baseSha)
    const start = lines.findIndex(line => line.startsWith('@@ '))
    if (source.path !== path || start < 0) throw Error('无法定位原文件。')
    const edited = applyHunks(source.content, lines.slice(start))
    if (drop && edited !== '') throw Error('删除目标与当前基线不一致。')
    if (new TextEncoder().encode(JSON.stringify({ original: source.content, edited, path })).length > 295 * 1024 ||
        [source.content, edited].some(s => new TextEncoder().encode(s).length > 256000 ||
          s.split('\n').length - Number(s.endsWith('\n')) > 6000))
      throw Error(path + ' 超出网页编辑容量，请保留补丁在本机继续。')
    files.push({ path, original: source.content, url: source.url, edited,
      fileChange: add ? (exec ? 'add-x' : 'add') : drop ? (exec ? 'delete-x' : 'delete') : undefined })
  }
  return { ...files[0], sourceLine: undefined, otherFiles: files.slice(1), codex: undefined, suggested: undefined,
    step: 2 as const, fixesIssue: false, runVersion: (work.runVersion ?? 0) + 1,
    previousRun: work.before ? { command: work.command, before: work.before, after: work.after } : work.previousRun,
    command: undefined, before: undefined }
}
