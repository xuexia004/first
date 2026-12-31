import type { Issue } from './types'

export type Feed = {
  issues: Issue[]
  fetchedAt: string
  partial: boolean
  stale?: boolean
  refreshing?: boolean
}

// One replaceable public batch per account. Keep it out of localStorage so
// large issue descriptions cannot crowd out drafts or the sync queue.
type Batch = { language: string; savedAt: number; feed: Feed }

export function usableBatch(record: Batch | undefined, language: string, now: number) {
  if (!record || record.language !== language) return
  const { feed, savedAt } = record
  const age = now - Date.parse(feed?.fetchedAt)
  if (!(age >= -60000 && age < 3600000 && savedAt <= now)) return
  if (!Array.isArray(feed.issues) || !feed.issues.length || feed.issues.length > 90) return
  if (!feed.issues.every(i => i?.pending && typeof i.repo === 'string' && Number.isInteger(i.number) &&
    typeof i.title === 'string' && typeof i.body === 'string' && Array.isArray(i.labels) &&
    Array.isArray(i.assignees) && i.url === `https://github.com/${i.repo}/issues/${i.number}`)) return
  return record
}

async function store(key: string, language: string, next?: Feed): Promise<Batch | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('contriblens:recommendations', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('batches')
    open.onerror = open.onblocked = () => reject()
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('batches', next ? 'readwrite' : 'readonly')
        const batches = tx.objectStore('batches')
        const read = batches.get(key)
        read.onsuccess = () => {
          const previous = usableBatch(read.result, language, Date.now())
          if (next && (!previous || Date.parse(next.fetchedAt) >= Date.parse(previous.feed.fetchedAt)))
            batches.put({ language, savedAt: Date.now(), feed: next }, key)
          resolve(previous)
        }
        tx.onabort = () => reject()
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

export const cachedBatch = (key: string, language: string) => store(key, language).catch(() => undefined)
export function saveBatch(key: string, language: string, feed: Feed) {
  if (!feed.refreshing && !feed.stale) void store(key, language, feed).catch(() => {})
}
