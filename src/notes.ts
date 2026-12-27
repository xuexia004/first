import type { Note } from './model'
import type { CloudConflict } from './cloudSync'

export type Notes = Record<string, Note>
export type Conflict = { id: string; remote?: Note; cloud?: CloudConflict }
const namespace = import.meta.env?.MODE === 'showcase' ? 'contriblens:showcase:' : 'contriblens:'
export const dbName = namespace + 'tasks'
export const prefix = namespace + 'v2:note:'
const legacy = namespace + 'v1:notes'

// Copy old monolithic and per-issue records without first doubling localStorage usage.
export function legacySnapshot(storage: Storage) {
  const originals = new Map<string, string>()
  const raw = storage.getItem(legacy)
  const notes: Notes = raw ? JSON.parse(raw) : {}
  if (raw) originals.set(legacy, raw)
  for (let n = 0; n < storage.length; n++) {
    const key = storage.key(n)
    if (!key?.startsWith(prefix)) continue
    const text = storage.getItem(key)
    if (text === null) continue
    originals.set(key, text)
    notes[key.slice(prefix.length)] = JSON.parse(text)
  }
  return {
    notes,
    // Only clear the exact records we read, after the IndexedDB commit succeeds.
    finish() {
      for (const [key, value] of originals)
        if (storage.getItem(key) === value) storage.removeItem(key)
    },
  }
}

export function sameContent(a?: Note, b?: Note) {
  function content(note?: Note) {
    // Database round-trips can reorder JSON object keys, even without a
    // substantive edit. Preserve array order and ignore navigation changes.
    return JSON.stringify(note, (key, value) => {
      if (key === 'step' || key === 'touched') return undefined
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value
      return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]))
    })
  }
  return content(a) === content(b)
}

// JSONB may reorder the evidence fields. Only changed evidence resets verification.
export function sameIssue(a: Note['issue'], b: Note['issue']) {
  return sameContent({ issue: a }, { issue: b })
}

export function conflictFor(id: string, base?: Note, local?: Note, remote?: Note) {
  if (!sameContent(remote, base) && !sameContent(remote, local)) return { id, remote }
}

export function openNotes(accountId?: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(accountId ? dbName + ':' + accountId : dbName, 1)
    open.onupgradeneeded = () => {
      open.result.createObjectStore('notes')
      if (accountId) {
        open.result.createObjectStore('replicas')
        open.result.createObjectStore('outbox')
      }
    }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(Error('请关闭旧标签页，再打开工作台。'))
  })
}

function transaction<T>(
  db: IDBDatabase, mode: IDBTransactionMode,
  run: (store: IDBObjectStore, result: (value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const syncing = mode === 'readwrite' && db.objectStoreNames.contains('outbox')
    const tx = db.transaction(syncing ? ['notes', 'outbox'] : 'notes', mode)
    let value: T
    tx.oncomplete = () => resolve(value)
    tx.onabort = () => reject(tx.error)
    run(tx.objectStore('notes'), (result) => { value = result })
  })
}

export async function initialNotes(accountId?: string) {
  try {
    const db = await openNotes(accountId)
    // Guests own the legacy browser cache. Signing in never imports it.
    const snapshot = accountId ? undefined : legacySnapshot(localStorage)
    const notes = await transaction<Notes>(db, 'readwrite', (store, result) => {
      const records: Notes = {}
      const cursor = store.openCursor()
      cursor.onsuccess = () => {
        const item = cursor.result
        if (item) {
          records[String(item.key)] = item.value
          item.continue()
          return
        }
        for (const [id, note] of Object.entries(snapshot?.notes ?? {})) {
          if (records[id]) continue
          store.add(note, id)
          records[id] = note
        }
        result(records)
      }
    })
    snapshot?.finish()
    return { db, notes }
  } catch {
    // Never overwrite an inaccessible database with a stale localStorage copy.
    return { db: undefined, notes: {} as Notes }
  }
}

export function readNote(db: IDBDatabase, id: string) {
  return transaction<Note | undefined>(db, 'readonly', (store, result) => {
    const request = store.get(id)
    request.onsuccess = () => result(request.result)
  })
}

// Reading the previous version and committing the replacement in one transaction
// is essential. Web Locks alone cannot synchronize Chromium's renderer caches.
export function persist(db: IDBDatabase, id: string, base?: Note, local?: Note) {
  return transaction<Conflict | undefined>(db, 'readwrite', (store, result) => {
    const request = store.get(id)
    request.onsuccess = () => {
      const conflict = conflictFor(id, base, local, request.result)
      if (!conflict) {
        if (local) store.put(local, id)
        else store.delete(id)
        // A crash between writing the note and queuing its upload must be safe.
        if (db.objectStoreNames.contains('outbox')) store.transaction.objectStore('outbox').put(true, id)
      }
      result(conflict)
    }
  })
}
