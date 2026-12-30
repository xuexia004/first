import { useCallback, useEffect, useRef, useState } from 'react'
import { persist, readNote, sameContent, type Notes, type Conflict } from './notes'
import type { Note } from './model'
import { getRecords, type ActiveSession, type CloudRecord, type CloudStatus, type NoteRecord } from './cloudSync'
import { allowsChatSync } from './accountData'
import { replicate, resolveCloud } from './noteReplication'
import { saveFile, stages } from './workflow'
import './note-sync.css'

export function useNotes(
  start: { db?: IDBDatabase; notes: Notes },
  session?: ActiveSession,
  onRecords?: (records: CloudRecord[]) => void,
  sharing = false,
) {
  const { db } = start
  const channel = useRef<BroadcastChannel | null>(null)
  const [notes, set] = useState(start.notes)
  const [failed, setFailed] = useState(!db)
  const [stale, setStale] = useState('')
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const [status, setStatus] = useState<CloudStatus>('idle')
  const onSnapshot = useRef(onRecords)
  onSnapshot.current = onRecords
  const incoming = useRef<(id: string) => Promise<void>>(async () => {})
  const cloud = useRef<{ signal: AbortSignal; run: () => Promise<void>; schedule: () => void } | null>(null)
  const syncNow = useCallback(async () => { await cloud.current?.run() }, [])
  const current = useRef(notes)
  const pending = useRef(new Set<string>())
  const writing = useRef(new Map<string, Promise<unknown>>())
  const writeErrors = useRef(new Set<string>())
  const unresolved = useRef(new Set<string>())

  // Await the actual IndexedDB transaction and any edits coalesced behind it.
  // Never wait for a follow-up write from inside the Web Lock it also needs.
  const committed = useCallback(async (id: string) => {
    while (writing.current.has(id)) await writing.current.get(id)
    return !!db && !pending.current.has(id) && !unresolved.current.has(id) && !writeErrors.current.has(id)
  }, [db])

  function replace(next: Notes) {
    current.current = next
    set(next)
  }

  function accept(id: string, value?: Note) {
    const next = { ...current.current }
    if (value) next[id] = value
    else delete next[id]
    replace(next)
    setStale((old) => old === id ? '' : old)
  }

  // Coalesce typing while waiting, then flush any edits made during the commit.
  function save(id: string, base?: Note) {
    if (!db || pending.current.has(id) || unresolved.current.has(id)) return
    pending.current.add(id)
    const write = async () => {
      const sent = current.current[id]
      const conflict = await persist(db, id, base, sent)
      pending.current.delete(id)
      writing.current.delete(id)
      writeErrors.current.delete(id)
      if (conflict) {
        unresolved.current.add(id)
        setConflicts((list) => [...list, conflict])
      } else {
        channel.current?.postMessage(id)
        cloud.current?.schedule()
        setStale((old) => old === id ? '' : old)
        if (sent !== current.current[id]) save(id, sent)
      }
    }
    function fail() {
      setFailed(true)
      pending.current.delete(id)
      writing.current.delete(id)
      writeErrors.current.add(id)
    }
    // Web Locks coalesce edits before the transaction. IndexedDB also protects
    // tabs on browsers that do not support Web Locks.
    const op = navigator.locks ? navigator.locks.request(session ? db.name + ':notes' : 'contriblens:notes', write) : write()
    writing.current.set(id, op.catch(fail))
  }

  function update(change: (prev: Notes) => Notes) {
    const prev = current.current
    const next = change(prev)
    replace(next)
    for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      if (prev[id] !== next[id]) save(id, prev[id])
    }
  }

  const route = location.hash
  useEffect(() => {
    if (!db) return
    let live = true
    async function sync(id: string) {
      if (!db || pending.current.has(id) || unresolved.current.has(id)) return
      const previous = current.current[id]
      try {
        const remote = await readNote(db, id)
        if (!live || current.current[id] !== previous || unresolved.current.has(id)) return
        if (previous && location.hash === '#review/' + encodeURIComponent(id)) {
          setStale(sameContent(remote, previous) ? '' : id)
        } else accept(id, remote)
      } catch {
        setFailed(true)
      }
    }
    incoming.current = sync
    const bus = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(db.name)
    channel.current = bus
    if (bus) bus.onmessage = (event) => { if (typeof event.data === 'string') void sync(event.data) }
    function preventLoss(event: BeforeUnloadEvent) {
      if (pending.current.size || unresolved.current.size || writeErrors.current.size) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    if (stale && route !== '#review/' + encodeURIComponent(stale)) void sync(stale)
    window.addEventListener('beforeunload', preventLoss)
    return () => {
      live = false
      channel.current = null
      bus?.close()
      window.removeEventListener('beforeunload', preventLoss)
    }
  }, [db, route, stale])

  useEffect(() => {
    if (!session || !db) return
    const controller = new AbortController()
    const signal = session.ended ? AbortSignal.any([controller.signal, session.ended]) : controller.signal
    const database = db
    const account = session
    let timer: number | undefined
    let running: Promise<void> | undefined
    let again = false
    const seen = new Map<string, NoteRecord>()
    const blocked = (id: string) => pending.current.has(id) || unresolved.current.has(id)

    async function sync() {
      setStatus('syncing')
      try {
        const records = await getRecords(account, signal, sharing && allowsChatSync(account))
        signal.throwIfAborted()
        onSnapshot.current?.(records)
        const retry = await replicate(database, account, records, signal, {
          blocked, seen,
          changed(id) {
            channel.current?.postMessage(id)
            void incoming.current(id)
          },
          conflict(id, conflict) {
            if (blocked(id)) return
            unresolved.current.add(id)
            accept(id, conflict.local)
            setConflicts((list) => [...list, { id, remote: conflict.incoming.value ?? undefined, cloud: conflict }])
          },
        })
        signal.throwIfAborted()
        if (retry) schedule()
        else if (!timer) setStatus('synced')
      } catch (error) {
        if (signal.aborted) return
        const offline = !navigator.onLine || error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'TimeoutError')
        setStatus(offline ? 'offline' : 'error')
      }
    }
    function run() {
      if (signal.aborted) return Promise.resolve()
      if (running) {
        again = true
        return running
      }
      running = (async () => {
        do {
          again = false
          window.clearTimeout(timer)
          timer = undefined
          await sync()
        } while (again && !signal.aborted)
        running = undefined
      })()
      return running
    }
    function schedule() {
      if (signal.aborted) return
      setStatus('pending')
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void run(), 450)
    }
    function poll() {
      if (!document.hidden && !running && !timer) void run()
    }
    cloud.current = { signal, run, schedule }
    const interval = window.setInterval(poll, 8000)
    window.addEventListener('online', poll)
    window.addEventListener('focus', poll)
    document.addEventListener('visibilitychange', poll)
    void run()
    return () => {
      controller.abort()
      cloud.current = null
      window.clearTimeout(timer)
      window.clearInterval(interval)
      window.removeEventListener('online', poll)
      window.removeEventListener('focus', poll)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [db, session?.csrf, session?.user.id, sharing])

  async function load(id: string) {
    if (!db) return
    const before = current.current[id]
    const remote = await readNote(db, id)
    if (before !== current.current[id]) return current.current[id]
    accept(id, remote)
    return remote
  }

  async function resolve(keepLocal: boolean) {
    const { id, remote, cloud: conflict } = conflicts[0]
    if (conflict) {
      const client = cloud.current
      if (!db || !client || !session || pending.current.has(id)) return current.current[id]
      pending.current.add(id)
      try {
        const applied = await resolveCloud(db, conflict, keepLocal, client.signal, session)
        if (applied) channel.current?.postMessage(id)
        unresolved.current.delete(id)
        setConflicts((list) => list.slice(1))
        const updated = await load(id)
        void syncNow()
        return updated
      } catch {
        if (!client.signal.aborted) {
          if (conflict.rollback) setStatus('error')
          else setFailed(true)
        }
        return current.current[id]
      } finally {
        pending.current.delete(id)
      }
    }
    unresolved.current.delete(id)
    setConflicts((list) => list.slice(1))
    setStale((old) => old === id ? '' : old)
    // A third edit since the dialog opened must prompt again.
    if (keepLocal) save(id, remote)
    else return load(id)
  }
  const cloudStatus: CloudStatus = conflicts.length ? 'conflict' : status
  return { notes, update, committed, failed, stale, load, conflict: conflicts[0], resolve, cloudStatus, syncNow }
}

function differences(note?: Note) {
  const work = note?.work
  return {
    记录: note ? '已保留' : '已删除',
    英文草稿: note?.draft,
    'PR 标题': work?.pr?.title,
    'PR 正文': work?.pr?.body,
    跟进备忘: work?.pr?.memo,
    调查计划: work?.summary,
    目标文件: work?.path,
    修改内容: work?.edited,
    回归结论: work?.outcome,
    已核对证据: note?.verified?.map((n) => n + 1).join('、'),
    收藏: note?.saved ? '已收藏' : '未收藏',
    进度: work ? stages[work.step ?? 0] : '未开始',
    最近操作: work?.touched && new Date(work.touched).toLocaleString('zh-CN'),
  }
}

export function NoteConflict({
  local,
  remote,
  resolve,
  cloud = false,
  rollback = false,
}: {
  cloud?: boolean
  rollback?: boolean
  local?: Note
  remote?: Note
  resolve: (keepLocal: boolean) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const issue = (local ?? remote)!.issue
  const sides = cloud ? ['本机', '云端'] : ['本页', '另一标签页']
  const left = differences(local)
  const right = differences(remote)
  const keys = Object.keys(left) as (keyof typeof left)[]
  return (
    <dialog
      className="note-conflict"
      aria-labelledby="conflict-title"
      ref={ref}
      onCancel={(event) => event.preventDefault()}
    >
      <section>
        <h2 id="conflict-title">这条任务存在多个版本</h2>
        <p>
          {issue.repo} #{issue.number} {rollback
            ? '云端记录缺失或版本回退，本机内容尚未同步。保留本机版本将重新上传，使用云端版本可能删除本机记录。'
            : cloud
            ? '在云端有更新。请选择要保留的版本。删除任务会同时移除本机的源码和日志。'
            : '在另一标签页有更新。本页改动尚未保存，请选择保留的版本。'}
          备份含完整记录，可能包含私人日志，请勿公开。
        </p>
        <div className="note-versions">
          {[left, right].map((value, index) => (
            <article key={index}>
              <strong>{sides[index]}</strong>
              <dl>
                {keys.filter((k) => left[k] !== right[k]).map((k) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{value[k] || '未填写'}</dd>
                  </div>
                ))}
              </dl>
              <details>
                <summary>完整记录</summary>
                {JSON.stringify(index === 0 ? local : remote, null, 2) ?? '已删除'}
              </details>
            </article>
          ))}
        </div>
        <footer>
          <button
            className="text-btn"
            onClick={() =>
              saveFile('issue-' + issue.number + '-backup.json', JSON.stringify({ local, remote }, null, 2))
            }
          >
            备份两个版本
          </button>
          <button className="btn" onClick={() => resolve(true)}>保留{sides[0]}版本</button>
          <button className="btn primary" onClick={() => resolve(false)}>使用{sides[1]}版本</button>
        </footer>
      </section>
    </dialog>
  )
}
