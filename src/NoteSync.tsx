import { useEffect, useRef, useState } from 'react'
import { dbName, persist, readNote, sameContent, type Notes, type Conflict } from './notes'
import type { Note } from './model'
import { saveFile, stages } from './workflow'
import './note-sync.css'

export function useNotes(start: { db?: IDBDatabase; notes: Notes }) {
  const { db } = start
  const channel = useRef<BroadcastChannel | null>(null)
  const [notes, set] = useState(start.notes)
  const [failed, setFailed] = useState(!db)
  const [stale, setStale] = useState('')
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const current = useRef(notes)
  const pending = useRef(new Set<string>())
  const unresolved = useRef(new Set<string>())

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
      if (conflict) {
        unresolved.current.add(id)
        setConflicts((list) => [...list, conflict])
      } else {
        channel.current?.postMessage(id)
        setStale((old) => old === id ? '' : old)
        if (sent !== current.current[id]) save(id, sent)
      }
    }
    function fail() {
      setFailed(true)
      pending.current.delete(id)
    }
    // Web Locks coalesce edits before the transaction. IndexedDB also protects
    // tabs on browsers that do not support Web Locks.
    const op = navigator.locks ? navigator.locks.request('contriblens:notes', write) : write()
    void op.catch(fail)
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
        if (!live || current.current[id] !== previous) return
        if (location.hash === '#review/' + encodeURIComponent(id)) {
          setStale(sameContent(remote, previous) ? '' : id)
        } else accept(id, remote)
      } catch {
        setFailed(true)
      }
    }
    const bus = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(dbName)
    channel.current = bus
    if (bus) bus.onmessage = (event) => { if (typeof event.data === 'string') void sync(event.data) }
    function preventLoss(event: BeforeUnloadEvent) {
      if (pending.current.size || unresolved.current.size) event.preventDefault()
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

  async function load(id: string) {
    if (!db) return
    const before = current.current[id]
    const remote = await readNote(db, id)
    if (before !== current.current[id]) return current.current[id]
    accept(id, remote)
    return remote
  }

  async function resolve(keepLocal: boolean) {
    const { id, remote } = conflicts[0]
    unresolved.current.delete(id)
    setConflicts((list) => list.slice(1))
    setStale((old) => old === id ? '' : old)
    // A third edit since the dialog opened must prompt again.
    if (keepLocal) save(id, remote)
    else return load(id)
  }
  return { notes, update, failed, stale, load, conflict: conflicts[0], resolve }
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
}: {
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
          {issue.repo} #{issue.number} 在另一标签页有更新。本页改动尚未保存，请选择保留的版本。
          备份含完整记录，可能包含私人日志，请勿公开。
        </p>
        <div className="note-versions">
          {[left, right].map((value, index) => (
            <article key={index}>
              <strong>{index === 0 ? '本页' : '另一标签页'}</strong>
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
          <button className="btn" onClick={() => resolve(true)}>保留本页版本</button>
          <button className="btn primary" onClick={() => resolve(false)}>使用另一标签页版本</button>
        </footer>
      </section>
    </dialog>
  )
}
