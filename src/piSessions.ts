import type { Turn } from './accountData'
import type { Issue } from './types'

export type SessionItem = {
  id: string
  title: string
  issue?: Issue
  hidden: boolean
  stage?: string
}
export type Memory = { text: string; provider?: string }

export type Thread = { id: string; turns: Turn[]; title: string }

// Original Issue keys stay readable in place. The timestamp sorts new
// conversations across devices, and the random component separates tabs.
export function newThread(issue: string) {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('')
  return issue + '~' + Date.now().toString(16).padStart(12, '0') + random
}

export function chatKey(key: string) {
  const match = /^([^~]+?)(~[0-9a-f]{24})?(?::p([1-9]\d{0,3}))?$/.exec(key)
  if (!match || !(match[1] === 'overview' && !match[2] || sessionRef(match[1]))) return
  return { issue: match[1], thread: match[1] + (match[2] ?? ''), page: Number(match[3] ?? 0) }
}

export function pageKey(thread: string, page: number) {
  return page ? thread + ':p' + page : thread
}

// A missing page can occur after a partial sync. Preserve the order of the
// pages we do have, including an old mixed overview on the original thread.
export function threadPages(keys: string[], issue: string) {
  const result = new Map<string, number[]>()
  for (const key of new Set(keys)) {
    const parsed = chatKey(key)
    if (!parsed || parsed.issue !== issue) continue
    const pages = result.get(parsed.thread) ?? []
    pages.push(parsed.page)
    result.set(parsed.thread, pages)
  }
  for (const pages of result.values()) pages.sort((a, b) => a - b)
  return result
}

export function threadList(issue: string, pages: Map<string, number[]>, read: (key: string) => Turn[], overview: Turn[]): Thread[] {
  const threads: Thread[] = []
  const ids = new Set([issue, ...pages.keys()])
  for (const id of ids) {
    const direct = (pages.get(id) ?? []).flatMap(page => read(pageKey(id, page)))
    const turns = id === 'overview' ? sessionTurns(id, [], direct)
      : sessionTurns(id, direct, id === issue ? overview : [])
    if (turns.length) threads.push({ id, turns, title: turns[0].q.trim() || '历史会话' })
  }
  return threads.sort((a,b) => b.id.localeCompare(a.id))
}

export function sessionRef(id: string) {
  const m = /^(demo:)?([a-z0-9-]+\/[a-z0-9._-]+)#([1-9]\d{0,10})$/i.exec(id)
  return m && !/\/\.{1,2}$/.test(m[2]) ? { repo: m[2], number: Number(m[3]), demo: !!m[1] } : undefined
}

export function typedIssue(value: string) {
  const text = value.trim().toLowerCase()
  const url = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9._-]+)\/issues\/([1-9]\d{0,10})\/?(?:[?#].*)?$/.exec(text)
  const id = url ? url[1] + '#' + url[2] : text
  const ref = sessionRef(id)
  return ref && !ref.demo ? id : undefined
}

// A prior release mixed turns for many Issues in overview. Read the matching
// slice in place, without migrating or uploading other conversations.
export function sessionTurns(context: string, direct: Turn[], overview: Turn[]) {
  const matches = (t: Turn) => (t.context ?? 'overview') === context
  const prior = overview.filter(matches)
  return context === 'overview' ? prior : [
    ...prior, ...direct.filter(t => !t.context || matches(t)),
  ]
}

export function modelHistory(turns: Turn[], context: string, mode: string) {
  // Legacy per-Issue archives did not mark their context. Keep them readable
  // but never include an unbound turn in a model request.
  return turns.filter(t => !t.error && (t.context ?? 'overview') === context && t.mode === mode)
    .flatMap(t => [
      { role: 'user' as const, content: t.q },
      { role: 'assistant' as const, content: t.answer.slice(0, 2600) },
    ])
}

export function sharedMemory(memory: Memory, provider: string) {
  return memory.provider === provider && provider !== 'guided' ? memory.text.trim().slice(0, 1200) || undefined : undefined
}
