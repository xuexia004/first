import {
  decideSync, mergeNote, projectNote, putRecord, RejectedRecord,
  type ActiveSession, type CloudConflict, type CloudRecord, type NoteRecord,
} from './cloudSync'
import type { Note } from './model'
import { dbName, sameContent } from './notes'

type Snapshot = { local?: Note; base?: NoteRecord; dirty: boolean }
type Action = { type: 'done' | 'changed' } | { type: 'push'; record: NoteRecord }
  | { type: 'conflict'; cloud: CloudConflict }

// IndexedDB serializes these transactions with local edits and other tabs.
// Never hold a transaction open over the network.
function reconcile(
  db: IDBDatabase, incoming: NoteRecord, signal: AbortSignal,
  choose: (snapshot: Snapshot) => ReturnType<typeof decideSync>,
): Promise<Action> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const id = incoming.key
    const tx = db.transaction(['notes', 'replicas', 'outbox'], 'readwrite')
    const notes = tx.objectStore('notes')
    const replicas = tx.objectStore('replicas')
    const outbox = tx.objectStore('outbox')
    const note = notes.get(id)
    const replica = replicas.get(id)
    const queued = outbox.get(id)
    let action: Action = { type: 'done' }
    tx.onabort = () => reject(tx.error ?? Error('同步已取消'))
    tx.oncomplete = () => resolve(action)
    // Requests in one transaction complete in issue order.
    queued.onsuccess = () => {
      if (signal.aborted) return tx.abort()
      const local: Note | undefined = note.result
      const base: NoteRecord | undefined = replica.result
      const decision = choose({ local, base, dirty: !!queued.result })
      if (decision === 'skip') return
      if (decision === 'conflict') {
        action = { type: 'conflict', cloud: { local, incoming } }
        return
      }
      if (incoming.version > (base?.version ?? 0)) replicas.put(incoming, id)
      if (decision === 'push') {
        outbox.put(true, id)
        action = { type: 'push', record: { ...incoming, value: projectNote(local) } }
        return
      }
      if (decision === 'pull') {
        const updated = mergeNote(local, incoming.value ?? undefined)
        if (updated) notes.put(updated, id)
        else notes.delete(id)
        action = { type: 'changed' }
      }
      outbox.delete(id)
    }
  })
}

export async function resolveCloud(
  db: IDBDatabase, conflict: CloudConflict, keepLocal: boolean, signal: AbortSignal,
) {
  const result = await reconcile(db, conflict.incoming, signal, ({ local, base }) => {
    if (!sameContent(conflict.local, local) || (base?.version ?? 0) >= conflict.incoming.version) return 'skip'
    return keepLocal ? 'push' : 'pull'
  })
  return result.type !== 'done'
}

function dirtyKeys(db: IDBDatabase) {
  return new Promise<string[]>((resolve, reject) => {
    const request = db.transaction('outbox').objectStore('outbox').getAllKeys()
    request.onsuccess = () => resolve(request.result.map(String))
    request.onerror = () => reject(request.error)
  })
}

type Handlers = {
  seen: Map<string, number>
  blocked: (id: string) => boolean
  changed: (id: string) => void
  conflict: (id: string, cloud: CloudConflict) => void
}

export async function replicate(
  db: IDBDatabase, session: ActiveSession, records: CloudRecord[], signal: AbortSignal, handlers: Handlers,
) {
  if (db.name !== dbName + ':' + session.user.id) throw Error('登录账号与本地工作区不匹配')
  const incoming = new Map<string, NoteRecord>()
  for (const record of records) if (record.kind === 'note') incoming.set(record.key, record as NoteRecord)
  const dirty = new Set(await dirtyKeys(db))
  for (const key of dirty) {
    if (!incoming.has(key)) incoming.set(key, { kind: 'note', key, version: 0, value: null })
  }

  let pending = false
  let rejected: RejectedRecord | undefined
  for (const [id, remote] of incoming) {
    if (handlers.blocked(id) || (!dirty.has(id) && handlers.seen.get(id) === remote.version)) continue
    const apply = (record: NoteRecord) => reconcile(db, record, signal, ({ local, dirty, base }) => {
      if (!dirty && base && base.version >= record.version) return 'skip'
      return decideSync(local, dirty, base, record)
    })
    let action = await apply(remote)
    if (action.type === 'push') {
      const sent = action.record
      // One oversized draft must not stop the account's other notes syncing.
      let result
      try {
        result = await putRecord(session, sent, signal)
      } catch (error) {
        if (!(error instanceof RejectedRecord)) throw error
        rejected = error
        continue
      }
      const updated = result.record as NoteRecord
      if (!result.conflict) {
        // Edits while PUT was in flight are based on its new version, and
        // remain queued. Never replace them with the response.
        action = await reconcile(db, updated, signal, ({ local, base }) => {
          if (base && base.version >= updated.version) return 'skip'
          return decideSync(local, true, updated, updated)
        })
      } else {
        action = await apply(updated)
      }
    }
    signal.throwIfAborted()
    if (action.type === 'changed' || action.type === 'done') handlers.seen.set(id, remote.version)
    if (action.type === 'changed') handlers.changed(id)
    if (action.type === 'conflict') handlers.conflict(id, action.cloud)
    if (action.type === 'push') pending = true
  }
  if (rejected) throw rejected
  return pending
}
