import { useCallback, useEffect, useRef, useState } from 'react'
import { putRecord, type ActiveSession, type CloudRecord, type CloudStatus } from './cloudSync'
import { type Trace } from './pi'
import { defaultSkills, localKey, useLocal } from './model'
import { mergeProfileEdit } from './profileMerge'

export type Turn = { q: string; answer: string; trace: Trace[]; error?: boolean; mode: string; context?: string }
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

function readPending(key: string): Store {
  try { return JSON.parse(localStorage.getItem(key) || '{}') }
  catch { return {} }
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
  const [initial] = useState<Store>(() => session ? readPending(key) : {})
  const data = useRef(initial)
  const written = useRef<Record<string, string>>(
    Object.fromEntries(Object.entries(initial).map(([k, item]) => [k, JSON.stringify(item)])),
  )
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

  // Keep the shared read/modify/write synchronous within an account-scoped
  // lock. Network requests never hold the lock.
  async function withOutbox<T>(fn: () => T) {
    return navigator.locks ? navigator.locks.request(key, fn) : fn()
  }

  function publish() {
    render(n => n + 1)
    void withOutbox(() => persist()).catch(() => setStorageError(true))
  }

  function persist() {
    render(n => n + 1)
    // Offline edits survive navigation. Acknowledged conversations live on the server.
    try {
      // A poll in another tab must not erase unsent changes from this tab.
      const pending = readPending(key)
      const previous = written.current
      const next: Record<string, string> = {}
      let changed = false
      for (const [k, item] of Object.entries(data.current)) {
        // A late failed PUT (or ack) must not replace a newer offline edit
        // written by a different tab while it was in flight.
        if (k === profile && JSON.stringify(pending[k]) !== previous[k]) {
          if (pending[k]) {
            data.current[k] = pending[k]
            next[k] = JSON.stringify(pending[k])
          } else if (previous[k]) {
            delete data.current[k]
          }
          continue
        }
        if (item.dirty) {
          next[k] = JSON.stringify(item)
          if (next[k] !== previous[k]) {
            pending[k] = item
            changed = true
          }
        } else if (previous[k] && previous[k] === JSON.stringify(pending[k])) {
          delete pending[k]
          changed = true
        }
      }
      if (changed) {
        if (Object.keys(pending).length) localStorage.setItem(key, JSON.stringify(pending))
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
    if (!session || sending.current.has(k) || !store[k].dirty || store[k].conflict || store[k].otherTab) return
    sending.current.add(k)
    try {
      while (store[k]?.dirty && !store[k].conflict && !store[k].otherTab) {
        const sent = store[k]
        // A storage event can arrive after a pending turn, retry or conflict
        // resolution. Re-check the device setting immediately before each PUT.
        const chat = sent.kind === 'conversation'
        if (chat && (!sharing || !allowsChatSync(session))) break
        const signal = chat ? (uploads.current ??= new AbortController()).signal : undefined
        const { record, conflict } = await putRecord(session, project(sent), signal)
        if (!store[k] || store[k].otherTab) break
        if (conflict) {
          // A restored database may have an earlier revision. Never spin on a 409.
          const latest = store[k]
          store[k] = equal(latest, record) ? record : { ...latest, conflict: record }
          break
        } else {
          const latest = store[k]
          store[k] = { ...latest, version: record.version, failed: false, dirty: !equal(latest, record) }
        }
      }
    } catch (error) {
      if (store[k] && !(error instanceof DOMException && error.name === 'AbortError')) {
        store[k] = { ...store[k], failed: true }
      }
    } finally {
      sending.current.delete(k)
      publish()
    }
  }

  function onRecords(records: CloudRecord[]) {
    const chats = sharing && session && allowsChatSync(session)
    for (const record of records) {
      if (record.kind === 'note' || (record.kind === 'conversation' && !chats)) continue
      if (!sending.current.has(id(record))) receive(record)
    }
    for (const [k, item] of Object.entries(data.current)) {
      if (item.kind !== 'conversation' || chats) void flush(k)
    }
    publish()
  }

  function edit(k: string, value: object | null) {
    const prev = data.current[k]
    data.current[k] = {
      kind: k === profile ? 'profile' : 'conversation', key: k === profile ? k : k.slice(5),
      value, version: prev?.version ?? 0, dirty: true, conflict: prev?.conflict,
    }
    publish()
    void flush(k)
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
        const pending = readPending(key)[profile]
        const latest = pending ?? data.current[profile]
        // This save or subsequent conflict resolution uses this exact snapshot.
        if (pending) written.current[profile] = JSON.stringify(pending)
        else delete written.current[profile]
        if (latest?.otherTab) {
          data.current[profile] = latest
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

  function conversation(context: string) {
    if (!sharing) return undefined
    const k = 'chat:' + context
    function read(): Turn[] {
      const value = data.current[k]?.value as { turns: Turn[] } | null
      return value?.turns.map(t => ({ ...t, trace: t.trace ?? [] })) ?? []
    }
    return {
      turns: read(),
      setTurns: (update: Turn[] | ((prev: Turn[]) => Turn[])) => {
        if (!session || !allowsChatSync(session)) return
        const turns = typeof update === 'function' ? update(read()) : update
        edit(k, turns.length ? { turns } : null)
      },
    }
  }

  const entries = Object.values(data.current).filter(item => item.kind === 'profile' || sharing)
  const conflict = entries.find(item => item.otherTab || item.conflict)
  function resolve(local: boolean) {
    if (conflict?.otherTab) {
      void withOutbox(() => {
        const current = readPending(key)[profile]
        if (!current || JSON.stringify(current) !== JSON.stringify(conflict)) {
          persist()
          return
        }
        const value = readProfile(local ? conflict.value : conflict.otherTab!)
        data.current[profile] = { ...conflict, value, otherTab: undefined }
        if (persist()) {
          storeProfile(value)
          void flush(profile)
        }
      }).catch(() => setStorageError(true))
      return
    }
    if (!conflict?.conflict) return
    const record = conflict.conflict
    const k = id(record)
    delete data.current[k]
    if (local) {
      data.current[k] = { ...record, value: conflict.value, dirty: true }
      void flush(k)
    } else receive(record)
    publish()
  }
  const status: CloudStatus = conflict ? 'conflict' : entries.some(i => i.failed) ? 'error'
    : entries.some(i => i.dirty) ? 'pending' : 'idle'
  return {
    ...currentProfile(), saveProfile, onRecords, conversation, sharing, consentToChats,
    chatKeys: entries.flatMap(item => item.kind === 'conversation' && item.value ? [item.key] : []),
    failed: skillError || settingsError || consentError || storageError, status, conflict, resolve,
  }
}

export type AccountData = ReturnType<typeof useAccountData>
