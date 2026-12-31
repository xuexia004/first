import { useEffect, useMemo, useRef, useState } from 'react'
import { issueId, localKey, useLocal, type Note } from './model'
import { sessionRef, sessionTurns, type Memory, type SessionItem } from './piSessions'
import { stages } from './workflow'
import type { AccountData, Turn } from './accountData'
import type { Issue } from './types'

export type ChatProps = {
  notes: Record<string, Note>
  conversation?: ReturnType<AccountData['conversation']>
  getConversation: AccountData['conversation']
  chatKeys: string[]
  sessionIssues: Issue[]
}

function localChats() {
  const ids: string[] = []
  try {
    const prefix = localKey('pi:')
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix)) ids.push(key.slice(prefix.length))
    }
  } catch { /* Storage may be blocked. */ }
  return ids
}

type Updates = Turn[] | ((turns: Turn[]) => Turn[])
type Link = { id: string; title: string }

export function usePiSessions(
  { notes, conversation, getConversation, chatKeys }: ChatProps, issue: Issue | undefined, issues: Issue[],
  context: string,
) {
  // Snapshot scoped keys while this account is active. A delayed reply never
  // computes a new storage key after a sign-out or a change of Issue.
  const prefix = localKey('pi:')
  const key = localKey('pi-memory:' + context)
  const scope = conversation ? 'shared' : 'device'
  const [previous] = useState(() => conversation ? [] : localChats())
  const [links, changeLinks, linkError] = useLocal<Link[]>('pi-links:' + scope, [])
  const [hidden, setHidden, hideError] = useLocal<string[]>('pi-hidden:' + scope, [])
  const [failed, setFailed] = useState(false)
  const [revision, render] = useState(0)
  const fallback = useRef(new Map<string, Turn[]>())
  const memories = useRef(new Map<string, Memory>())
  function read(id: string): Turn[] {
    if (fallback.current.has(id)) return fallback.current.get(id)!
    try {
      const stored = JSON.parse(localStorage.getItem(prefix + id) ?? '[]')
      if (Array.isArray(stored)) return stored.filter(t => typeof t?.q === 'string' && typeof t.answer === 'string')
        .map(t => ({ ...t, trace: Array.isArray(t.trace) ? t.trace : [] }))
    } catch { /* Continue without malformed local history. */ }
    return []
  }
  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === key || event.key?.startsWith(prefix)) render(n => n + 1)
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [key, prefix])
  const direct = context === 'overview' ? conversation : getConversation(context)
  const sharing = !!conversation
  // Avoid parsing two histories (which may contain long tool outputs) on
  // every keystroke or streamed progress update.
  const local = useMemo(() => sharing ? undefined : {
    overview: read('overview'), direct: context === 'overview' ? [] : read(context),
  }, [context, prefix, revision, sharing])
  const overview = conversation?.turns ?? local?.overview ?? []
  const turns = sessionTurns(context, direct?.turns ?? local?.direct ?? [], overview)

  function write(id: string, update: Updates) {
    const cloud = id === 'overview' ? conversation : direct
    if (cloud) return cloud.setTurns(update)
    const value = typeof update === 'function' ? update(read(id)) : update
    try {
      if (value.length) localStorage.setItem(prefix + id, JSON.stringify(value))
      else localStorage.removeItem(prefix + id)
      fallback.current.delete(id)
    } catch {
      setFailed(true)
      fallback.current.set(id, value)
    }
    render(n => n + 1)
  }

  function setTurns(update: Updates) {
    if (context === 'overview') {
      write(context, all => {
        const general = all.filter(t => !t.context || t.context === context)
        const rest = all.filter(t => t.context && t.context !== context)
        const next = typeof update === 'function' ? update(general) : update
        // Do not evict other Issues' pre-upgrade local history as the user
        // continues a general chat. Synced records are limited to ten turns.
        return conversation ? [...rest, ...next].slice(-10) : [...rest, ...next]
      })
    } else {
      write(context, update)
      if (Array.isArray(update) && !update.length && overview.some(t => t.context === context)) {
        write('overview', all => all.filter(t => t.context !== context))
      }
    }
  }

  function remember(i: Issue) {
    const id = issueId(i)
    changeLinks(prev => [{ id, title: conversation ? '' : i.title.slice(0, 240) },
      ...prev.filter(item => item.id !== id)].slice(0, 100))
    setHidden(prev => prev.filter(item => item !== id))
  }

  function hide(id: string, remove: boolean) {
    setHidden(prev => remove ? [...prev, id] : prev.filter(item => item !== id))
  }

  function saveMemory(value: Memory) {
    try {
      if (value.text) localStorage.setItem(key, JSON.stringify(value))
      else localStorage.removeItem(key)
      memories.current.delete(key)
    } catch {
      setFailed(true)
      memories.current.set(key, value)
    }
    if (issue && value.text) remember(issue)
    render(n => n + 1)
  }
  function readMemory(): Memory {
    if (memories.current.has(key)) return memories.current.get(key)!
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (typeof value?.text === 'string') return value
    } catch { /* Keep a new editor available if local data is malformed. */ }
    return { text: '' }
  }

  const known = new Map<string, Issue>()
  if (issue) known.set(issueId(issue), issue)
  for (const i of issues) known.set(issueId(i), i)
  for (const n of Object.values(notes)) known.set(issueId(n.issue), n.issue)
  const ordered = Object.values(notes).filter(n => n.work && !n.work.archived)
    .sort((a,b) => (b.work?.touched || '').localeCompare(a.work?.touched || ''))
  const recent = new Map(links.map(entry => [entry.id, entry.title]))
  const ids = new Set([context, ...recent.keys(), ...ordered.map(n => issueId(n.issue)), ...chatKeys, ...previous,
    ...overview.flatMap(t => t.context ? [t.context] : [])].filter(id => sessionRef(id)))
  function item(id: string): SessionItem {
    const target = known.get(id)
    const step = notes[id]?.work?.step
    return { id, title: target?.title ?? recent.get(id) ?? '', issue: target,
      hidden: hidden.includes(id), stage: step === undefined ? undefined : stages[step] }
  }
  const memory = useMemo(readMemory, [key, revision])
  return {
    turns, setTurns, hide, remember, memory, saveMemory,
    items: Array.from(ids, item),
    candidates: [...known.keys()].filter(id => !ids.has(id) || hidden.includes(id)).map(item),
    storageError: failed || linkError || hideError,
  }
}
