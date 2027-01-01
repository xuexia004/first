import { useCallback, useEffect, useRef, useState } from 'react'
import { putRecord, type ActiveSession, type CloudRecord, type CloudStatus } from './cloudSync'
import { type Trace } from './pi'
import { defaultSkills, localKey, useLocal } from './model'
import { mergeProfileEdit } from './profileMerge'

export type Turn = { q: string; answer: string; trace: Trace[]; error?: boolean; mode: string; context?: string }
export type ChatStore = {
  keys: string[]
  read: (id: string) => Turn[]
  write: (id: string, turns: Turn[]) => void
}
type Item = CloudRecord & { dirty?: boolean; conflict?: CloudRecord; failed?: boolean; otherTab?: Profile }
type Store = Record<string, Item>
export type Profile = {
  skills: string[]
  displayName: string
  bio: string
  experience: 'any' | 'beginner' | 'intermediate' | 'advanced'
  timeBudget: 'any' | 'short' | 'medium' | 'long'
}

const emptySettings: Omit<Profile, 'skills'> = {
  displayName: '', bio: '', experience: 'any', timeBudget: 'any',
}

// Normalize the previous skills-only schema and JSONB key order before comparing versions.
export function readProfile(value: object | null): Profile {
  const item = (value ?? {}) as Partial<Profile>
  return {
    skills: item.skills ?? defaultSkills,
    displayName: item.displayName ?? '',
    bio: item.bio ?? '',
    experience: item.experience ?? 'any',
    timeBudget: item.timeBudget ?? 'any',
  }
}

const profile = 'preferences'
const id = (record: CloudRecord) => record.kind === 'profile' ? profile : 'chat:' + record.key

// Compare only public fields. Tool traces (including local checks) stay on this device.
function project(item: Item): CloudRecord {
  const { kind, key, version, value } = item
  if (kind === 'profile' && value) return { kind, key, version, value: readProfile(value) }
  if (kind !== 'conversation' || !value) return { kind, key, version, value }
  const turns = (value as { turns: Turn[] }).turns.filter(t => !t.error)
    .map(({ q, answer, mode, context }) => ({ q, answer, mode, ...(context && { context }) }))
  return { kind, key, version, value: turns.length ? { turns } : null }
}

function equal(a: Item, b: CloudRecord) {
  return JSON.stringify(project(a).value) === JSON.stringify(project(b).value)
}

function readPending(key: string): Store | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* An unreadable queue must never be overwritten as an empty one. */ }
}

// Use the existing per-account key. Unlike ordinary preferences, consent must
// never be written back by another tab mounting with an outdated value.
export function allowsChatSync(session: ActiveSession) {
  try { return !session.ended?.aborted && localStorage.getItem(localKey('share-pi')) === 'true' }
  catch { return false }
}

export function useAccountData(session?: ActiveSession) {
  const [skills, changeSkills, skillError] = useLocal('skills', defaultSkills)
  const [settings, changeSettings, settingsError] = useLocal('personal', emptySettings)
  const [sharing, setSharing] = useState(() => !!session && allowsChatSync(session))
  const [consentError, setConsentError] = useState(false)
  const uploads = useRef<AbortController | null>(null)
  const key = 'contriblens:pending:' + session?.user.id
  const [initial] = useState<Store>(() => session ? readPending(key) ?? {} : {})
  const data = useRef(initial)
  const written = useRef<Store>({ ...initial })
  const sending = useRef(new Set<string>())
  const [storageError, setStorageError] = useState(false)
  const [, render] = useState(0)

  const refreshConsent = useCallback(() => {
    if (!session) return
    const enabled = allowsChatSync(session)
    if (!enabled) {
      uploads.current?.abort()
      uploads.current = null
      // Keep unsent outbox entries paused. Only a new opt-in can resume them.
      for (const [k, item] of Object.entries(data.current)) {
        if (item.kind === 'conversation' && !item.dirty) delete data.current[k]
      }
    }
    setSharing(enabled)
  }, [session])

  useEffect(() => {
    if (!session) return
    const name = localKey('share-pi')
    function changed(e: StorageEvent) {
      if (e.key === null || e.key === name) refreshConsent()
    }
    window.addEventListener('storage', changed)
    window.addEventListener('focus', refreshConsent)
    document.addEventListener('visibilitychange', refreshConsent)
    refreshConsent()
    return () => {
      uploads.current?.abort()
      window.removeEventListener('storage', changed)
      window.removeEventListener('focus', refreshConsent)
      document.removeEventListener('visibilitychange', refreshConsent)
    }
  }, [session, refreshConsent])

  // Refresh the entire outbox before computing an edit, including pages a
  // different tab added or cleared. No network request holds this lock.
  async function withOutbox<T>(fn: () => T) {
    const run = () => {
      const pending = readPending(key)
      if (!pending) throw Error('无法读取待同步记录')
      for (const k of new Set([...Object.keys(pending), ...Object.keys(written.current)])) {
        if (JSON.stringify(pending[k]) === JSON.stringify(written.current[k])) continue
        if (pending[k]) data.current[k] = pending[k]
        else delete data.current[k]
      }
      written.current = pending
      return fn()
    }
    return navigator.locks ? navigator.locks.request(key, run) : run()
  }

  function persist() {
    render(n => n + 1)
    // Offline edits survive navigation. Acknowledged conversations live on the server.
    try {
      const next = Object.fromEntries(Object.entries(data.current).filter(([, item]) => item.dirty))
      const snapshot = JSON.stringify(next)
      if (snapshot !== JSON.stringify(written.current)) {
        if (Object.keys(next).length) localStorage.setItem(key, snapshot)
        else localStorage.removeItem(key)
      }
      written.current = next
      setStorageError(false)
      return true
    } catch {
      setStorageError(true)
      return false
    }
  }

  function receive(record: CloudRecord) {
    const k = id(record)
    const item = data.current[k]
    if (item?.otherTab) return
    if (item && record.version <= item.version) return
    if (item?.dirty && !equal(item, record)) {
      data.current[k] = { ...item, conflict: record }
      return
    }
    data.current[k] = record
    if (record.kind === 'profile') storeProfile(readProfile(record.value))
  }

  async function flush(k: string) {
    const store = data.current
    if (!session || sending.current.has(k) || !store[k]?.dirty || store[k].conflict || store[k].otherTab) return
    sending.current.add(k)
    try {
      while (store[k]?.dirty && !store[k].conflict && !store[k].otherTab) {
        const sent = store[k]
        // A storage event can arrive after a pending turn, retry or conflict
        // resolution. Re-check the device setting immediately before each PUT.
        const chat = sent.kind === 'conversation'
        if (chat && (!sharing || !allowsChatSync(session))) break
        const signal = chat ? (uploads.current ??= new AbortController()).signal : undefined
        let result: Awaited<ReturnType<typeof putRecord>> | undefined
        try {
          result = await putRecord(session, project(sent), signal)
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') break
        }
        // Reconcile against the current queue after the request. A delayed
        // failure cannot replace another tab's edit, and an ack only advances
        // the version of the page that was actually sent.
        const retry = await withOutbox(() => {
          const latest = store[k]
          if (session.ended?.aborted || !latest?.dirty || latest.otherTab || latest.version !== sent.version) return false
          if (!result) {
            if (latest === sent) store[k] = { ...latest, failed: true }
            persist()
            return false
          }
          const { record, conflict } = result
          if (latest.conflict && (conflict || latest.conflict.version !== record.version || !equal(latest.conflict, record))) {
            return false
          }
          if (conflict) {
            // A restored database may have an earlier revision. Never spin on a 409.
            store[k] = equal(latest, record) ? record : { ...latest, conflict: record }
          } else {
            store[k] = { ...latest, version: record.version, failed: false,
              dirty: !equal(latest, record), conflict: undefined }
          }
          return persist() && !conflict
        })
        if (!retry) break
      }
    } catch {
      setStorageError(true)
    } finally {
      sending.current.delete(k)
      render(n => n + 1)
    }
  }

  function onRecords(records: CloudRecord[]) {
    void withOutbox(() => {
      if (!session || session.ended?.aborted) return
      const chats = sharing && allowsChatSync(session)
      for (const record of records) {
        if (record.kind === 'note' || (record.kind === 'conversation' && !chats)) continue
        if (!sending.current.has(id(record))) receive(record)
      }
      if (persist()) for (const [k, item] of Object.entries(data.current)) {
        if (item.kind !== 'conversation' || chats) void flush(k)
      }
    }).catch(() => setStorageError(true))
  }

  function consentToChats(enabled: boolean) {
    if (!session) return
    try {
      if (enabled) localStorage.setItem(localKey('share-pi'), 'true')
      else localStorage.removeItem(localKey('share-pi'))
      setConsentError(false)
    } catch { setConsentError(true) }
    refreshConsent()
  }

  function storeProfile({ skills, ...other }: Profile) {
    changeSkills(skills)
    changeSettings(other)
  }

  function currentProfile() {
    const record = data.current[profile]
    return readProfile(record ? record.value : { skills, ...settings })
  }

  async function saveProfile(patch: Partial<Profile>, base: Partial<Profile>) {
    if (!session) {
      storeProfile({ ...currentProfile(), ...patch })
      return 'saved'
    }
    try {
      return await withOutbox(() => {
        if (session.ended?.aborted) return 'failed'
        const latest = data.current[profile]
        if (latest?.otherTab) {
          render(n => n + 1)
          return 'blocked'
        }
        const current = latest ? readProfile(latest.value) : currentProfile()
        const { value, other } = mergeProfileEdit(current, base, patch)
        data.current[profile] = {
          kind: 'profile', key: profile, value, version: latest?.version ?? 0, dirty: true,
          conflict: latest?.conflict, otherTab: other,
        }
        if (!persist()) return 'failed'
        storeProfile(value)
        if (other) return 'conflict'
        void flush(profile)
        return 'saved'
      })
    } catch {
      setStorageError(true)
      return 'failed'
    }
  }

  function chatKeys() {
    return Object.values(data.current).flatMap(item => item.kind === 'conversation' && item.value ? [item.key] : [])
  }
  function readTurns(id: string): Turn[] {
    const value = data.current['chat:' + id]?.value as { turns: Turn[] } | null
    return value?.turns.map(t => ({ ...t, trace: t.trace ?? [] })) ?? []
  }
  function editChat(change: (store: ChatStore) => void) {
    void withOutbox(() => {
      if (!session || !sharing || !allowsChatSync(session)) return
      const changed = new Set<string>()
      function write(id: string, turns: Turn[]) {
        const k = 'chat:' + id
        const prev = data.current[k]
        data.current[k] = {
          kind: 'conversation', key: id, value: turns.length ? { turns } : null,
          version: prev?.version ?? 0, dirty: true, conflict: prev?.conflict,
        }
        changed.add(k)
      }
      change({ keys: chatKeys(), read: readTurns, write })
      if (persist()) for (const k of changed) void flush(k)
    }).catch(() => setStorageError(true))
  }
  function conversation(id: string) {
    return sharing ? { turns: readTurns(id), edit: editChat } : undefined
  }

  const entries = Object.values(data.current).filter(item => item.kind === 'profile' || sharing)
  const conflict = entries.find(item => item.otherTab || item.conflict)
  function resolve(local: boolean) {
    if (!conflict) return
    void withOutbox(() => {
      if (!session || session.ended?.aborted) return
      const k = id(conflict)
      if (JSON.stringify(data.current[k]) !== JSON.stringify(conflict)) {
        persist()
        return
      }
      if (conflict.otherTab) {
        const value = readProfile(local ? conflict.value : conflict.otherTab)
        data.current[profile] = { ...conflict, value, otherTab: undefined }
        if (persist()) {
          storeProfile(value)
          void flush(profile)
        }
      } else if (conflict.conflict) {
        const record = conflict.conflict
        delete data.current[k]
        if (local) data.current[k] = { ...record, value: conflict.value, dirty: true }
        else receive(record)
        if (persist() && local) void flush(k)
      }
    }).catch(() => setStorageError(true))
  }
  const status: CloudStatus = conflict ? 'conflict' : entries.some(i => i.failed) ? 'error'
    : entries.some(i => i.dirty) ? 'pending' : 'idle'
  return {
    ...currentProfile(), saveProfile, onRecords, conversation, sharing, consentToChats,
    chatKeys: sharing ? chatKeys() : [],
    failed: skillError || settingsError || consentError || storageError, status, conflict, resolve,
  }
}

export type AccountData = ReturnType<typeof useAccountData>
