import { useEffect, useMemo, useRef, useState } from 'react'
import { issueId, localKey, useLocal, type Note } from './model'
import { chatKey, newThread, pageKey, sessionRef, threadList, threadPages, type Memory, type SessionItem, type Thread } from './piSessions'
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

function storageKeys(storage: 'localStorage' | 'sessionStorage', prefix: string) {
  const ids: string[] = []
  try {
    const store = window[storage]
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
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
  const drafts = localKey('pi-input:' + (conversation ? 'shared:' : ''))
  const [active, activate, activeError] = useLocal<Record<string, string>>('pi-active:' + scope, {})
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
  const deviceKeys = useMemo(() => [...storageKeys('localStorage', prefix), ...fallback.current.keys()], [prefix, revision])
  const sharing = !!conversation
  // Only load the selected Issue. Reading a private device archive never
  // passes those turns to a cloud setter or to the model.
  const localOverview = useMemo(() => read('overview'), [prefix, revision])
  const overview = conversation?.turns ?? localOverview
  const keys = sharing ? chatKeys : deviceKeys
  const pages = useMemo(() => threadPages(keys, context), [keys, context])
  const saved = useMemo(() => threadList(context, pages,
    id => sharing ? getConversation(id)?.turns ?? [] : read(id), overview),
    [context, pages, sharing, getConversation, overview])
  const selected = active[context]
  const parsed = typeof selected === 'string' ? chatKey(selected) : undefined
  const thread = parsed?.issue === context && parsed.thread === selected
    ? selected : saved[0]?.id ?? context
  const turns = saved.find(t => t.id === thread)?.turns ?? []
  const threads = useMemo(() => {
    const rows = [...saved]
    const unsent = storageKeys('sessionStorage', drafts)
    for (const id of new Set([thread, ...unsent])) {
      if (chatKey(id)?.issue !== context || rows.some(row => row.id === id)) continue
      let text = ''
      try { text = sessionStorage.getItem(drafts + id)?.trim() ?? '' } catch { /* Memory only. */ }
      rows.unshift({ id, title: text ? '草稿 · ' + text : '新会话', turns: [] })
    }
    return rows
  }, [thread, saved, drafts, context])
  function selectThread(id: string) {
    activate(prev => ({ ...prev, [context]: id }))
  }
  function startThread() {
    if (issue && issueId(issue) === context) remember(issue)
    selectThread(newThread(context))
  }
  function deviceArchive(): Thread[] {
    return sharing ? threadList(context, threadPages(deviceKeys, context), read, localOverview) : []
  }

  function write(id: string, update: Updates) {
    const cloud = getConversation(id)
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

  // Write only the last page. A response may arrive after the user has
  // already switched threads. Its closure still owns the original page keys.
  function lastPage() {
    const page = pages.get(thread)?.at(-1) ?? 0
    const id = pageKey(thread, page)
    const rows = getConversation(id)?.turns ?? read(id)
    return { id, page, rows }
  }
  function append(turn: Turn) {
    const { id, page, rows } = lastPage()
    // The sync contract limits one record to ten turns and 512 KiB.
    const next = [...rows, turn]
    const large = sharing && new Blob([JSON.stringify(next)]).size > 500 * 1024
    if (rows.length && (rows.length >= 10 || large)) write(pageKey(thread, page + 1), prev => [...prev, turn])
    else write(id, prev => [...prev, turn])
  }
  function markApplied() {
    write(lastPage().id, rows => rows.map((t, i) => i !== rows.length - 1 ? t :
      { ...t, trace: [...t.trace, { label: '已应用到本地工作区', state: 'done' }] }))
  }
  function clearThread() {
    for (const page of pages.get(thread) ?? []) {
      const id = pageKey(thread, page)
      if (id !== 'overview') write(id, [])
      else write(id, all => all.filter(t => t.context && t.context !== 'overview'))
    }
    if (thread === context && thread !== 'overview' && overview.some(t => t.context === context)) {
      write('overview', all => all.filter(t => t.context !== context))
    }
    selectThread(thread)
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
  const allKeys = sharing ? chatKeys.concat(deviceKeys) : deviceKeys
  const legacy = sharing ? overview.concat(localOverview) : overview
  const ids = new Set([context, ...recent.keys(), ...ordered.map(n => issueId(n.issue)),
    ...allKeys.map(k => chatKey(k)?.issue ?? ''), ...legacy.map(t => t.context ?? '')].filter(id => sessionRef(id)))
  function item(id: string): SessionItem {
    const target = known.get(id)
    const step = notes[id]?.work?.step
    return { id, title: target?.title ?? recent.get(id) ?? '', issue: target,
      hidden: hidden.includes(id), stage: step === undefined ? undefined : stages[step] }
  }
  const memory = useMemo(readMemory, [key, revision])
  return {
    turns, thread, threads, selection: active, selectThread, startThread, append, markApplied, clearThread, deviceArchive,
    draftKey: drafts + thread, hide, remember, memory, saveMemory,
    items: Array.from(ids, item),
    candidates: [...known.keys()].filter(id => !ids.has(id) || hidden.includes(id)).map(item),
    storageError: failed || linkError || hideError || activeError,
  }
}
