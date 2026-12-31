import { useEffect, useSyncExternalStore } from 'react'
import { issueId, localKey } from './model'
import type { Issue } from './types'
import { appendPage, markRead, refreshSnapshot, validPart, type Entry, type Feedback, type Part, type Snapshot, type Source } from './feedback'
import { validTracking, type Tracked } from './workflow'

export function feedbackKey(issue: Issue, pr?: number) {
  return localKey('feedback:' + issueId(issue) + ':' + (pr ?? 'issue'))
}

// Full replies can be larger than the remaining localStorage quota. Keep
// them off the note replication path, including edits to read markers.
const memory = new Map<string, Snapshot>()
export function hasRecentFeedback(issue: Issue, pr?: number) {
  const snapshot = memory.get(feedbackKey(issue, pr))
  return !!snapshot && !snapshot.failed.length && Date.now() - snapshot.at < 300000
}
const unavailable = new Set<string>()
const changes = new EventTarget()

async function edit(key: string, fn?: (old?: Snapshot) => Snapshot | undefined) {
  let result: Snapshot | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('contriblens:feedback', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('inbox')
      request.onblocked = request.onerror = () => reject()
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('inbox', fn ? 'readwrite' : 'readonly')
        const store = tx.objectStore('inbox')
        const get = store.get(key)
        get.onsuccess = () => {
          const old = get.result as Snapshot | undefined
          result = fn ? fn(old) : old
          if (fn && result && result !== old) store.put(result, key)
        }
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject()
        db.close()
      }
    })
    unavailable.delete(key)
  } catch {
    unavailable.add(key)
    const old = memory.get(key)
    result = fn ? fn(old) : old
  }
  if (result) {
    memory.set(key, result)
    changes.dispatchEvent(new Event(key))
  }
}

export function useFeedback(key: string) {
  const snapshot = useSyncExternalStore(notify => {
    changes.addEventListener(key, notify)
    return () => changes.removeEventListener(key, notify)
  }, () => memory.get(key))
  useEffect(() => { void edit(key) }, [key])
  return { snapshot, temporary: unavailable.has(key) }
}

export function readMessages(key: string, rows: Entry[]) {
  return edit(key, old => old && markRead(old, rows))
}

export function rememberFeedback(issue: Issue, pr: number | undefined, data: Feedback, at: number) {
  if (data.issue !== issue.number) throw Error('讨论与当前 Issue 编号不一致。')
  return edit(feedbackKey(issue, pr), old => refreshSnapshot(old, data, at, !!pr))
}

export async function requestPR(issue: Issue, number: number, signal: AbortSignal) {
  const params = new URLSearchParams({ repo: issue.repo, number: String(number), issue: String(issue.number) })
  const data = await get('pr?' + params, signal)
  if (!validTracking(data, issue.repo, number) || (data.feedback && data.feedback.issue !== issue.number))
    throw Error('未能核实返回的 Issue 和 PR，请检查仓库与编号。')
  return data as Tracked & { feedback?: Feedback }
}

async function get(path: string, signal: AbortSignal) {
  const response = await fetch('/api/' + path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(29000)]), cache: 'no-store',
  })
  const data = await response.json()
  if (!response.ok) {
    const error = Error(data.error || '未能读取 GitHub 讨论。')
    if (response.status === 429) error.name = 'RateLimitError'
    throw error
  }
  return data
}

export async function requestPage(issue: Issue, pr: number | undefined, source: Source, signal: AbortSignal,
                                  previous?: Snapshot) {
  const page = (previous?.parts[source]?.page ?? 0) + 1
  const params = new URLSearchParams({
    repo: issue.repo, number: String(source === 'issue' ? issue.number : pr), source, page: String(page),
  })
  const key = feedbackKey(issue, pr)
  const at = Date.now()
  const part: Part = await get('feedback?' + params, signal)
  if (!validPart(part, source)) throw Error('讨论数据不完整，请稍后重试。')
  if (signal.aborted) return
  if (!previous) return rememberFeedback(issue, pr, { issue: issue.number, parts: { issue: part } }, at)
  return edit(key, old => old?.at === previous.at ? appendPage(old, source, page, part) : old)
}
