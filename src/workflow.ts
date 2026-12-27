import type { Issue } from './types'
import { draftText, prStatus } from './recommend'
import { generatePR, reviewDraft, type DraftBasis } from './prDraft'
export { generatePR } from './prDraft'

export type Stage = 0 | 1 | 2 | 3 | 4
export const stages = ['核对与沟通', '源码调查', '复现与修改', '回归验证', 'PR 与跟进']
export type Run = { passed: boolean; output: string }
export type Check = {
  patch: string
  added: number
  removed: number
  checks: { name: string; passed: boolean; detail: string }[]
  baseline?: Run
  result?: Run
}
export type Work = {
  archived?: boolean
  via?: 'feed' | 'search' | 'scan' | 'demo'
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
  origin?: 'example' | 'manual' | 'docker'
  exits?: { before: number; after: number }
  runVersion?: number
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
export type StepProps = StageProps & { go: (step: Stage) => void }
export type Context = {
  branch: string
  ref: string
  paths: string[]
  truncated: boolean
  guide: string | null
}
export type Source = { path: string; content: string; url: string }
export type Example = { path: string; original: string; suggested: string; command: string }

export function progress(work: Work, verified: number[]) {
  const step1 = [0, 1, 2].every((i) => verified.includes(i))
  const step2 = !!work.path && work.original !== undefined && !!work.summary?.trim()
  const step3 = !!work.check?.patch && !!work.before?.trim()
  const passed = !!work.check?.checks.length && work.check.checks.every((c) => c.passed)
  const step4 =
    step3 &&
    passed &&
    !!work.after?.trim() &&
    ((work.outcome === 'pass' && !!work.command?.trim()) || work.outcome === 'skip')
  return [step1, step2, step3, step4, !!work.pr?.tracked]
}

export const resetRun: Partial<Work> = {
  check: undefined,
  after: undefined,
  outcome: undefined,
  origin: undefined,
  exits: undefined,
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
  const data = await response.json().catch(() => {
    throw Error('无法读取服务响应，请检查本地服务。')
  })
  if (!response.ok) throw Error(data.error || '请求失败，请重试。')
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

export function checkFile(issue: Issue, w: Work, edited: string) {
  return api<Check>('lab', {
    action: 'check',
    path: w.path,
    original: w.original,
    edited,
    example: issue.demo ? issue.number : undefined,
  })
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

export type PRWork = {
  title?: string
  body?: string
  bodyBasis?: DraftBasis
  previousBody?: string
  fork?: string
  head?: string
  tracked?: Tracked
  memo?: string
}

function codeBlock(content?: string, language = '') {
  if (!content) return
  // Use longer fences when a patch itself changes Markdown code examples.
  const width = (content.match(/~+/g) ?? []).reduce((n, s) => Math.max(n, s.length + 1), 3)
  const fence = '~'.repeat(width)
  return fence + language + '\n' + content + (content.endsWith('\n') ? '' : '\n') + fence
}

export function contributionReport(i: Issue, w: Work, verified: number[], draft?: string) {
  const done = progress(w, verified)
  const run = w.origin === 'example' ? '内置示例' : w.origin === 'docker' ? '导入的容器记录' : '手动记录'
  const result = w.outcome ? { pass: '通过', fail: '未通过', skip: '已跳过' }[w.outcome] : '未验证'
  const pr = generatePR(i, w)
  const review = reviewDraft(w, pr)
  const tracked = w.pr?.tracked
  return (
    [
      '# ' + i.title,
      (i.demo ? '演示数据 · ' : '') + i.repo + ' #' + i.number,
      i.url,
      stages.map((name, k) => '- [' + (done[k] ? 'x' : ' ') + '] ' + name).join('\n'),
      !i.demo && prReminder(i),
      '## 调查记录',
      w.summary,
      w.url || w.path,
      w.ref,
      '## 留言草稿',
      codeBlock(draft ?? draftText(i)),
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
      '已发现关联 PR ' + issue.prs.map((pr) => '#' + pr.number).join('、') +
      '。请先核对工作范围，避免重复提交。'
    )
  if (prStatus(issue) === 'similar') return '有标题相似的 PR，请先核对改动是否重叠。'
  if (prStatus(issue) !== 'clear')
    return '关联 PR 尚未完全核实，请先回到核对步骤刷新证据。'
  return ''
}
