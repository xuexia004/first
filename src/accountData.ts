import { useRef, useState } from 'react'
import { putRecord, type ActiveSession, type CloudRecord, type CloudStatus } from './cloudSync'
import { type Trace } from './pi'
import { defaultSkills, useLocal } from './model'

export type Turn = { q: string; answer: string; trace: Trace[]; error?: boolean; mode: string }
type Item = CloudRecord & { dirty?: boolean; conflict?: CloudRecord; failed?: boolean }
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
    .map(({ q, answer, mode }) => ({ q, answer, mode }))
  return { kind, key, version, value: turns.length ? { turns } : null }
}

function equal(a: Item, b: CloudRecord) {
  return JSON.stringify(project(a).value) === JSON.stringify(project(b).value)
}

function readPending(key: string): Store {
  try { return JSON.parse(localStorage.getItem(key) || '{}') }
  catch { return {} }
}

export function useAccountData(session?: ActiveSession) {
  const [skills, changeSkills, skillError] = useLocal('skills', defaultSkills)
  const [settings, changeSettings, settingsError] = useLocal('personal', emptySettings)
  const [consent, setConsent, consentError] = useLocal('share-pi', false)
  const key = 'contriblens:pending:' + session?.user.id
  const [initial] = useState<Store>(() => session ? readPending(key) : {})
  const data = useRef(initial)
  const written = useRef<Record<string, string>>(
    Object.fromEntries(Object.entries(initial).map(([k, item]) => [k, JSON.stringify(item)])),
  )
  const sending = useRef(new Set<string>())
  const [storageError, setStorageError] = useState(false)
  const [, render] = useState(0)
  const sharing = !!session && consent

  function publish() {
    render(n => n + 1)
    // Offline edits survive navigation. Acknowledged conversations live on the server.
    try {
      // A poll in another tab must not erase unsent changes from this tab.
      const pending = readPending(key)
      const previous = written.current
      const next: Record<string, string> = {}
      let changed = false
      for (const [k, item] of Object.entries(data.current)) {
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
    } catch { setStorageError(true) }
  }

  function receive(record: CloudRecord) {
    const k = id(record)
    const item = data.current[k]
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
    if (!session || sending.current.has(k) || !store[k].dirty || store[k].conflict) return
    sending.current.add(k)
    try {
      while (store[k].dirty && !store[k].conflict) {
        const sent = store[k]
        const { record, conflict } = await putRecord(session, project(sent))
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
    } catch {
      store[k] = { ...store[k], failed: true }
    } finally {
      sending.current.delete(k)
      publish()
    }
  }

  function onRecords(records: CloudRecord[]) {
    for (const record of records) {
      if (record.kind === 'note' || (record.kind === 'conversation' && !sharing)) continue
      if (!sending.current.has(id(record))) receive(record)
    }
    for (const [k, item] of Object.entries(data.current)) {
      if (item.kind !== 'conversation' || sharing) void flush(k)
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
    if (!enabled) {
      // Discard downloaded history when returning to the local conversation.
      for (const [k, item] of Object.entries(data.current)) {
        if (item.kind === 'conversation' && !item.dirty) delete data.current[k]
      }
    }
    setConsent(enabled)
  }

  function storeProfile({ skills, ...other }: Profile) {
    changeSkills(skills)
    changeSettings(other)
  }

  function currentProfile() {
    const record = data.current[profile]
    return readProfile(record ? record.value : { skills, ...settings })
  }

  function saveProfile(patch: Partial<Profile>) {
    const next = { ...currentProfile(), ...patch }
    storeProfile(next)
    if (session) edit(profile, next)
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
        const turns = typeof update === 'function' ? update(read()) : update
        edit(k, turns.length ? { turns } : null)
      },
    }
  }

  const entries = Object.values(data.current).filter(item => item.kind === 'profile' || sharing)
  const conflict = entries.find(item => item.conflict)
  function resolve(local: boolean) {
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
    failed: skillError || settingsError || consentError || storageError, status, conflict, resolve,
  }
}

export type AccountData = ReturnType<typeof useAccountData>
