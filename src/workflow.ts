import { importedTestGap, patchHash } from './verification.ts'
import { webPatch } from './handoff.ts'
import type { Issue } from './types'
import type { Note } from './model'
import type { Thread } from './discovery'
import { draftText, prStatus, pullLabel } from './recommend.ts'
import { evidenceWarning, generatePR, reviewDraft, bilingualDraft, type BilingualCopy, type ChineseReview, type DraftBasis } from './prDraft.ts'
export { generatePR } from './prDraft.ts'

export type Stage = 0 | 1 | 2 | 3 | 4
export const stages = ['核对与沟通', '源码调查', '复现与修改', '回归验证', 'PR 与跟进']
export type Run = { passed: boolean; output: string }
export type EvidenceAlert = 'changed' | 'closed' | 'unavailable'
export type StatusListener = (issue: Issue, thread?: Thread) => void
type RunNotes = { command?: string; before?: string; after?: string }
export type WorkFile = {
  path: string
  fileChange?: 'add' | 'add-x' | 'delete' | 'delete-x'
  sourceLine?: number
  original: string
  edited?: string
  url?: string
}
export type Check = {
  jobId?: string
  paths?: string[]
  patch: string
  digest?: string
  added: number
  removed: number
  checks: { name: string; passed: boolean; detail: string }[]
  baseline?: Run
  result?: Run
}
export type Work = {
  fileChange?: WorkFile['fileChange']
  codex?: import('./codexTask').CodexWork
  graph?: import('./graphTypes').GraphReport
  otherFiles?: WorkFile[]
  evidenceAlert?: EvidenceAlert
  archived?: boolean
  via?: 'feed' | 'search' | 'scan' | 'demo' | 'trends'
  startedAt?: string
  step?: Stage
  touched?: string
  branch?: string
  ref?: string
  path?: string
  sourceLine?: number
  original?: string
  edited?: string
  url?: string
  suggested?: string
  summary?: string
  command?: string
  before?: string
  after?: string
  check?: Check
  outcome?: 'pass' | 'fail' | 'skip'
  origin?: 'example' | 'manual' | 'docker' | 'local'
  publicVerification?: string
  fixesIssue?: boolean
  exits?: { before: number; after: number }
  runVersion?: number
  previousRun?: RunNotes
  pr?: PRWork
}
export interface StageProps {
  issue: Issue
  work: Work
  ready: boolean
  stale?: boolean
  update: (patch: Partial<Work>) => void
  toast: (message: string) => void
}
export type StepProps = StageProps & { go: (step: Stage) => void; jobToken?: string }
export type Context = {
  branch: string
  ref: string
  paths: string[]
  truncated: boolean
  guide: string | null
}
export type Source = { path: string; content: string; url: string }
export type Example = { path: string; original: string; suggested: string; command: string }

// A new cross-reference need not advance the issue's updatedAt. Match the
// full URL so an unrelated Issue or the same PR number in a fork cannot match.
export function timelinePulls(issue: Issue, thread: Thread) {
  const known = new Set(issue.prs?.map(p => p.url.toLowerCase()))
  const pulls: Thread['events'] = []
  for (const event of thread.events) {
    if (event.kind !== 'cross-referenced') continue
    const url = event.url
    const match = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d{0,9})$/i.exec(url)
    if (!match || known.has(url.toLowerCase())) continue
    known.add(url.toLowerCase())
    pulls.push(event)
  }
  return pulls
}

// The timeline is cached separately from the evidence endpoint. Never replace
// a fresh check with a slower response for an earlier revision.
export function evidenceChanged(issue: Issue, thread?: Thread): EvidenceAlert | undefined {
  if (issue.demo) return
  if (!thread || thread.repo.toLowerCase() !== issue.repo.toLowerCase() || thread.number !== issue.number)
    return 'unavailable'
  if (Date.parse(thread.updatedAt) < Date.parse(issue.updatedAt)) return
  if (thread.state === 'closed') return 'closed'
  const sameNames = (left: string[], right: string[]) =>
    JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
  if (
    thread.updatedAt !== issue.updatedAt ||
    thread.comments !== issue.comments ||
    thread.title !== issue.title ||
    (!issue.pending && thread.body !== issue.body) ||
    !sameNames(thread.labels, issue.labels) ||
    !sameNames(thread.assignees, issue.assignees) ||
    timelinePulls(issue, thread).length
  ) return 'changed'
}

export function invalidateEvidence(note: Note, alert: EvidenceAlert, thread?: Thread): Note {
  if (note.issue.demo) return note
  const additions = thread && alert === 'changed' ? timelinePulls(note.issue, thread)
    .flatMap(e => e.pull?.url === e.url ? [e.pull] : []) : []
  const current = thread && alert !== 'unavailable'
    ? {
        title: thread.title, body: thread.body, updatedAt: thread.updatedAt,
        comments: thread.comments, assignees: thread.assignees, labels: thread.labels,
      }
    : {}
  const evidenceAlert = alert === 'unavailable' && note.work?.evidenceAlert === 'closed' ? 'closed' : alert
  return {
    ...note,
    issue: {
      ...note.issue, ...current,
      // Unknown coverage is not evidence that a known PR disappeared. Keep
      // positive references so a subsequent timeline page won't rediscover them.
      prs: additions.length || note.issue.prs?.length ? [...(note.issue.prs ?? []), ...additions] : null,
      possiblePrs: undefined, discussion: null,
      prCheck: { timeline: 'unavailable', open: 'unavailable' },
    },
    verified: [],
    work: { ...note.work, evidenceAlert },
  }
}

export function evidenceNotice(issue: Issue, work: Work) {
  if (issue.demo) return ''
  if (work.evidenceAlert === 'closed') return '这条 Issue 已关闭。请先确认是否重新开放，再刷新证据。'
  if (work.evidenceAlert === 'changed') return 'GitHub 有更新，请刷新证据并重新核对。'
  if (work.evidenceAlert === 'unavailable') return '证据刷新失败，旧核对已失效。请重新刷新证据。'
  if (issue.pending || !issue.prCheck) return '证据尚未核实，请先刷新证据。'
  if (issue.prCheck.timeline === 'unavailable' || issue.prCheck.open === 'unavailable')
    return '关联 PR 查询失败，请刷新证据后再核对。'
  return ''
}

export function progress(work: Work, verified: number[], issue: Issue) {
  const step1 = !evidenceNotice(issue, work) && [0, 1, 2].every((i) => verified.includes(i))
  const accepted = work.codex?.report
  const step2 = (work.codex ? !!accepted && work.codex.task.baseSha === work.ref &&
    work.codex.task.repo === issue.repo && work.codex.task.issue === issue.number &&
    work.codex.updatedAt === issue.updatedAt && accepted.patchSha256 === work.check?.digest
    : !!work.path && work.original !== undefined) && !!work.summary?.trim()
  const step3 = !!work.check?.patch && !!work.before?.trim() && (!work.codex || step2)
  const passed = !!work.check?.checks.length && work.check.checks.every((c) => c.passed)
  const step4 =
    step3 &&
    passed && !work.check?.jobId && !importedTestGap(work) &&
    !!work.after?.trim() && !evidenceWarning(work.publicVerification) && (!work.codex || !!work.publicVerification?.trim()) &&
    ((work.outcome === 'pass' && !!work.command?.trim()) || work.outcome === 'skip')
  return [step1, step2, step3, step4, !!work.pr?.tracked]
}

export function preparationGap(w: Work, done: boolean[]): [Stage, string, string?] | undefined {
  if (!done[0]) return [0, '完成 Issue 证据核对']
  if (!done[1]) {
    if (w.codex && !w.codex.report) return [2, w.codex.jobId ? '查看 Codex 任务' : '审阅并接收 Codex 补丁']
    if (!w.path && !w.codex) return [1, '选择要修改的文件']
    if (!w.summary?.trim()) return [w.codex ? 3 : 1, '补充修改摘要']
    return [1, '重新核对任务基线']
  }
  if (done[3]) return
  if (!w.check?.patch) return [2, '生成补丁']
  if (w.check.jobId) return [3, '查看独立复测进度']
  if (!w.check.checks.length || w.check.checks.some(c => !c.passed)) return [2, '修复补丁检查问题']
  if (importedTestGap(w)) return [3, '没有有效用例，请重新验证']
  if (w.outcome === 'fail') return [3, '复测未通过，查看记录']
  if (!w.before?.trim() || !w.after?.trim() || !w.outcome) return [3, '补齐修改前后记录和结论']
  if (w.outcome === 'pass' && !w.command?.trim()) return [3, '补充验证命令']
  if (evidenceWarning(w.publicVerification)) return [3, '检查公开验证摘要', 'public-verification']
  if (w.codex && !w.publicVerification?.trim()) return [3, '补充英文公开验证摘要', 'public-verification']
}

export const resetRun: Partial<Work> = {
  check: undefined,
  publicVerification: undefined,
  after: undefined,
  outcome: undefined,
  origin: undefined,
  exits: undefined,
  previousRun: undefined,
}

// A correction to the baseline invalidates the result, but the notes must
// survive subsequent keystrokes, reloads and changes of workflow step.
export function editRun(work: Work, change: RunNotes): Partial<Work> {
  const baseline = 'command' in change || 'before' in change
  const { command, before, after } = work
  const replace = !!work.outcome || (baseline && !!after)
  return {
    ...(replace && {
      previousRun: { command, before, after },
      runVersion: (work.runVersion ?? 0) + 1,
    }),
    ...(baseline && { after: undefined }),
    origin: 'manual', outcome: undefined, exits: undefined, publicVerification: undefined,
    ...change,
  }
}

export async function api<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  if (import.meta.env?.MODE === 'showcase') {
    const { demoRequest } = await import('./showcase')
    signal?.throwIfAborted()
    return demoRequest(path, body) as T
  }
  const response = await fetch('/api/' + path, {
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    signal: signal ?? AbortSignal.timeout(90000),
  })
  const failure = (message: string) => Object.assign(Error(message), {
    status: response.status, retryLater: response.headers.has('Retry-After'),
  })
  if (response.status === 401) throw failure('站点访问已过期，请刷新页面并重新登录后重试。')
  const data = await response.json().catch(() => {
    throw failure('服务暂时无法响应，请稍后重试。')
  })
  if (!response.ok) {
    const retry = Number(response.headers.get('Retry-After'))
    if ([429, 503].includes(response.status) && /^(evidence|context|tree|file)\?/.test(path) &&
        Number.isSafeInteger(retry) && retry > 0 && retry <= 86400) {
      const after = new Date(Date.now() + retry * 1000)
      throw failure('GitHub 请求受限，预计 ' + after.toLocaleTimeString('zh-CN', { hour12: false }) + ' 后可重试。')
    }
    throw failure(data.error || '请求失败，请重试。')
  }
  return data as T
}

export function saveFile(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function workFiles(w: Work): WorkFile[] {
  if (!w.path || w.original === undefined) return []
  const { path, original, url, sourceLine, edited, fileChange } = w
  return [{ path, original, url, sourceLine, edited, fileChange }, ...(w.otherFiles ?? [])]
}

export function modifiedFiles(w: Work) {
  return workFiles(w).filter((f) => f.edited !== undefined && f.original !== f.edited)
}

export function switchFile(w: Work, file: WorkFile): Partial<Work> {
  // Only the active file changes. Reorder neither the patch nor the review basis.
  const remaining = workFiles(w).filter((f) => f.path !== file.path)
  return { ...file, edited: file.edited, url: file.url, sourceLine: file.sourceLine, fileChange: file.fileChange,
    otherFiles: remaining, suggested: undefined }
}

// Verification belongs to the entire diff at its base revision. An untouched
// active file can have either an absent edit or its original text.
export function recheckedWork(previous: Work, base: Work, check: Check): Work {
  const same = previous.ref === base.ref && previous.check?.patch === check.patch &&
    previous.command === base.command && previous.before === base.before
  return { ...base, ...(!same && resetRun),
    check: same && previous.check?.jobId ? { ...check, jobId: previous.check.jobId } : check }
}

export async function checkFile(issue: Issue, w: Work, edited: string, signal?: AbortSignal) {
  const files = (issue.demo ? workFiles({ ...w, edited }) : modifiedFiles({ ...w, edited })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  if (!files.length) throw Error('当前还没有改动。')
  if (files.length > 8 || new Set(files.map((f) => f.path)).size !== files.length)
    throw Error('每个补丁最多包含 8 个不同的文件。')
  // Use the same bounded checks for each file. Publish no partial patch on failure.
  const result: Check = { paths: [], patch: '', checks: [], added: 0, removed: 0 }
  for (const file of files) {
    const check = await api<Check>('lab', {
      action: 'check', path: file.path, original: file.original, edited: file.edited,
      example: issue.demo ? issue.number : undefined,
    }, signal)
    if (issue.demo) return check
    if (!check.patch) throw Error('生成文件差异失败，请检查修改内容。')
    result.paths!.push(file.path)
    result.added += check.added
    result.removed += check.removed
    result.patch += webPatch(file, check.patch, files.some(f => !!f.fileChange))
    if (new TextEncoder().encode(result.patch).length > 1024 * 1024) throw Error('合并补丁超过 1 MiB，请拆分改动。')
    const checks = file.fileChange?.startsWith('delete') && !file.edited
      ? check.checks.filter(item => !item.name.endsWith('语法')) : check.checks
    result.checks.push(...checks.map((item) => files.length > 1
      ? { ...item, name: file.path + ' · ' + item.name } : item))
  }
  if (crypto.subtle) result.digest = await patchHash(result.patch)
  return result
}

export const states = { open: '待评审', draft: '草稿', merged: '已合并', closed: '已关闭' }

export type Tracked = {
  number: number
  title: string
  url: string
  state: keyof typeof states
  updatedAt: string
  comments: number
}

export function validTracking(data: Tracked, repo: string, number: number) {
  return Number.isSafeInteger(number) && number > 0 && data?.number === number &&
    typeof data.url === 'string' && data.url.toLowerCase() === `https://github.com/${repo.toLowerCase()}/pull/${number}` &&
    Object.hasOwn(states, data.state) && typeof data.updatedAt === 'string' && Number.isFinite(Date.parse(data.updatedAt)) &&
    typeof data.title === 'string' && Number.isSafeInteger(data.comments) && data.comments >= 0
}

export function staleTracking(current: Tracked | undefined, next: Tracked) {
  return current?.number === next.number && (Date.parse(next.updatedAt) < Date.parse(current.updatedAt) ||
    (current.state === 'merged' && next.state !== 'merged'))
}

export type PRWork = {
  localReview?: ChineseReview
  title?: string
  body?: string
  bodyBasis?: DraftBasis
  previousBody?: string
  fork?: string
  head?: string
  tracked?: Tracked
  memo?: string
  memoHistory?: { number: number; memo: string }[]
}

export async function composePR(issue: Issue, work: Work, provider: string, signal: AbortSignal) {
  const warning = evidenceWarning(work.publicVerification)
  if (warning) throw Error(warning)
  const copy = await api<BilingualCopy>('pr-draft', {
    mode: 'compose', provider, title: issue.title, summary: work.summary, path: work.check?.paths?.join(', ').slice(0, 1024) || work.path,
    ...(!importedTestGap(work) && work.publicVerification?.trim() && { verification: work.publicVerification.trim() }),
  }, AbortSignal.any([signal, AbortSignal.timeout(88000)]))
  return bilingualDraft(issue, work, copy)
}

// Store notes against their PR when switching or unlinking. An unbound
// draft can be written before the first lookup and follows that first PR.
export function changeTracking(pr: PRWork, next?: Tracked): PRWork {
  if (next && staleTracking(pr.tracked, next)) return pr
  const old = pr.tracked?.number
  if (old === next?.number) return { ...pr, tracked: next }
  const history = (pr.memoHistory ?? []).filter((item) => item.number !== old && item.number !== next?.number)
  if (old && pr.memo) history.push({ number: old, memo: pr.memo })
  const restored = pr.memoHistory?.find((item) => item.number === next?.number)?.memo
  const memo = [restored, !old && pr.memo].filter(Boolean).join('\n\n')
  return { ...pr, tracked: next, memo: memo || undefined, memoHistory: history.length ? history : undefined }
}

function codeBlock(content?: string, language = '') {
  if (!content) return
  // Use longer fences when a patch itself changes Markdown code examples.
  const width = (content.match(/~+/g) ?? []).reduce((n, s) => Math.max(n, s.length + 1), 3)
  const fence = '~'.repeat(width)
  return fence + language + '\n' + content + (content.endsWith('\n') ? '' : '\n') + fence
}

export function contributionReport(i: Issue, w: Work, verified: number[], draft?: string) {
  const done = progress(w, verified, i)
  const notice = evidenceNotice(i, w)
  const run = w.origin === 'example' ? '内置示例' : w.origin === 'docker' ? '导入的容器记录' : w.origin === 'local' ? '导入的本机记录' : '手动记录'
  const result = w.outcome && !importedTestGap(w) ? { pass: '通过', fail: '未通过', skip: '已跳过' }[w.outcome] : '未验证'
  const pr = generatePR(i, w)
  const review = reviewDraft(w, pr)
  const tracked = w.pr?.tracked
  return (
    [
      '# ' + i.title,
      (i.demo ? '演示数据 · ' : '') + i.repo + ' #' + i.number,
      i.url,
      stages.map((name, k) => '- [' + (done[k] ? 'x' : ' ') + '] ' + name).join('\n'),
      notice || (!i.demo && prReminder(i)),
      '## 调查记录',
      w.codex?.report && '外部修改 · ' + (w.codex.report.mode === 'codex' ? 'Codex CLI' : '人工回收') +
        ' · SHA-256 ' + w.codex.report.patchSha256,
      w.graph?.guide?.caution,
      w.graph?.guide?.caution && w.graph.guide.url + '#L' + w.graph.guide.line,
      w.graph && 'CodeGraph · ' + w.graph.index.ref + ' · ' + w.graph.summary,
      w.summary,
      w.check?.paths?.length
        ? w.check.paths.map((path) => workFiles(w).find((f) => f.path === path)?.url || path).join('\n')
        : w.url || w.path,
      w.ref,
      '## 留言草稿',
      codeBlock(draft ?? (notice ? undefined : draftText(i))),
      '## 验证 · ' + result,
      w.origin && run,
      i.demo && codeBlock(w.command),
      i.demo && w.before && '修改前',
      i.demo && codeBlock(w.before),
      i.demo && w.after && '修改后',
      i.demo && codeBlock(w.after),
      !i.demo && w.origin && '原始命令和运行记录仅在工作区中查看。',
      w.check?.checks
        .map((t) => '- ' + t.name + ' · ' + (t.passed ? '通过' : '未通过') + ' · ' + t.detail)
        .join('\n'),
      w.check?.patch && '## 补丁',
      codeBlock(w.check?.patch, 'diff'),
      '## PR 草稿',
      w.pr?.title ?? pr.title,
      (review.conflict || review.inconsistent) && '原稿待核对，以下为根据最新验证生成的草稿。',
      codeBlock(review.inconsistent ? pr.body : review.body, 'markdown'),
      (tracked || w.pr?.memo) && '## 评审与跟进',
      tracked &&
        (i.demo ? '模拟 ' : '') +
          '#' +
          tracked.number +
          ' · ' +
          states[tracked.state] +
          ' · ' +
          tracked.comments +
          ' 条评论',
      tracked?.url,
      w.pr?.memo,
    ]
      .filter(Boolean)
      .join('\n\n') + '\n'
  )
}

export function prReminder(issue: Issue) {
  if (issue.demo) return ''
  if (issue.prs?.length)
    return (
      (prStatus(issue) === 'external' ? '跨仓库引用 ' : '已发现关联 PR ') +
      issue.prs.map(pr => pullLabel(issue, pr)).join('、') + '。请核对本仓库进展，避免重复提交。'
    )
  if (prStatus(issue) === 'similar') return '有标题相似的 PR，请先核对改动是否重叠。'
  if (prStatus(issue) !== 'clear')
    return '关联 PR 尚未完全核实，请先回到核对步骤刷新证据。'
  return ''
}
