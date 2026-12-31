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
