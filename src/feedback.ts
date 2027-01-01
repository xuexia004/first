import type { Tracked } from './workflow.ts'

export const sources = ['issue', 'reply', 'review', 'inline'] as const
export type Source = typeof sources[number]
export const labels = { issue: 'Issue 留言', reply: 'PR 回复', review: '评审', inline: '行内意见' }
export const outcomes: Record<string, string> = {
  COMMENTED: '已评论', APPROVED: '已批准', CHANGES_REQUESTED: '要求修改', DISMISSED: '评审已撤销',
}

export type Message = {
  id: number
  author: string
  association: string
  bot: boolean
  createdAt: string
  updatedAt: string
  body: string
  intro?: string
  truncated?: boolean
  tailHash?: string
  state?: string
  path?: string
  line?: number | null
  originalLine?: number | null
  parent?: number | null
  reviewId?: number | null
}
export type Part = { items: Message[]; more: boolean; last?: number; page?: number }
export type Feedback = { issue: number; parts: Partial<Record<Source, Part | null>> }
export type Snapshot = {
  at: number
  parts: Partial<Record<Source, Part & { checked: number }>>
  failed: Source[]
  read: Record<string, string>
}
export type Entry = Message & { source: Source; key: string }

const positive = (id: unknown) => Number.isSafeInteger(id) && Number(id) > 0
export function validPart(part: Part | null | undefined, source: Source): part is Part {
  return !!part && typeof part.more === 'boolean' && (!part.last || positive(part.last)) &&
    Array.isArray(part.items) && part.items.length <= 200 && part.items.every(m =>
      m && positive(m.id) && typeof m.author === 'string' && typeof m.bot === 'boolean' &&
      typeof m.body === 'string' && (m.intro === undefined || typeof m.intro === 'string') &&
      (m.tailHash === undefined || (typeof m.tailHash === 'string' && /^[a-f0-9]{64}$/.test(m.tailHash))) &&
      typeof m.updatedAt === 'string' && typeof m.createdAt === 'string' &&
      Number.isFinite(Date.parse(m.updatedAt)) && Number.isFinite(Date.parse(m.createdAt)) &&
      (source !== 'review' || (typeof m.state === 'string' && Object.hasOwn(outcomes, m.state))) &&
      (source !== 'inline' || (typeof m.path === 'string' && (m.parent == null || positive(m.parent)) &&
        (m.line == null || positive(m.line)) && (m.originalLine == null || positive(m.originalLine)))))
}

export function messageLink(repo: string, issue: number, pr: number | undefined, m: Entry) {
  const root = 'https://github.com/' + repo + (m.source === 'issue' ? '/issues/' + issue : '/pull/' + pr)
  const anchor = m.source === 'inline' ? 'discussion_r' : m.source === 'review' ? 'pullrequestreview-' : 'issuecomment-'
  return root + '#' + anchor + m.id
}

export function entries(snapshot?: Snapshot): Entry[] {
  return sources.flatMap(source => (snapshot?.parts[source]?.items ?? []).map(m => ({
    ...m, source, key: source + ':' + m.id,
  }))).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id - a.id)
}

function unique(rows: Message[]) {
  const byId = new Map<number, Message>()
  for (const row of rows) {
    const old = byId.get(row.id)
    if (!old || Date.parse(row.updatedAt) >= Date.parse(old.updatedAt)) byId.set(row.id, row)
  }
  return [...byId.values()]
}

export function refreshSnapshot(old: Snapshot | undefined, data: Feedback, at: number, withPr: boolean): Snapshot {
  if (old && old.at > at) return old
  const next: Snapshot = { at, parts: {}, read: readMarkers(old), failed: [] }
  for (const kind of sources) {
    if (!withPr && kind !== 'issue') continue
    const part = data.parts?.[kind]
    if (validPart(part, kind)) {
      next.parts[kind] = { ...part, items: unique(part.items), page: 1, checked: at }
    } else {
      next.failed.push(kind)
      if (old?.parts[kind]) next.parts[kind] = old.parts[kind]
    }
  }
  return next
}

export function appendPage(old: Snapshot, source: Source, page: number, data: Part) {
  const part = old.parts[source]
  if (!part?.more || page !== (part.page ?? 1) + 1 || !validPart(data, source)) return old
  const more = data.more && (!part.last || page + 1 < part.last)
  return { ...old, read: readMarkers(old), parts: { ...old.parts, [source]: {
    ...part, items: unique([...part.items, ...data.items]), page, more,
  } } }
}

function stamp(m: Message) {
  return m.updatedAt + '/' + (m.state ?? '')
}

// GitHub reviews can keep the same submitted_at through edits. Include a
// compact local FNV-1a fingerprint without duplicating the body in read marks.
function version(m: Message) {
  let hash = 0x811c9dc5
  for (let i = 0; i < m.body.length; i++) hash = Math.imul(hash ^ m.body.charCodeAt(i), 0x01000193)
  return stamp(m) + '/' + m.body.length + '/' + (hash >>> 0) + (m.truncated ? '+' + (m.tailHash ?? '') : '')
}

function legacyRead(seen: string | undefined, m: Message) {
  if (!seen) return false
  // Old truncated snapshots can only be compared by their visible prefix once.
  return seen === stamp(m) || (!!m.tailHash && seen.endsWith('+') && seen === version({ ...m, tailHash: undefined }))
}

function readMarkers(old?: Snapshot) {
  const read = { ...old?.read }
  // Upgrade timestamp-only markers against the cached body before replacing it.
  for (const source of sources) {
    for (const m of old?.parts[source]?.items ?? []) {
      const key = source + ':' + m.id
      if (legacyRead(read[key], m)) read[key] = version(m)
    }
  }
  return read
}

export function unread(snapshot: Snapshot, m: Entry) {
  const seen = snapshot.read[m.key]
  return !seen || (!legacyRead(seen, m) && seen !== version(m))
}

export function markRead(snapshot: Snapshot, rows: Entry[]) {
  const read = { ...snapshot.read }
  for (const row of rows) read[row.key] = version(row)
  return { ...snapshot, read }
}

// Never let discussion text become a field of a synchronized PR or a draft.
export function statusOnly(data: Tracked): Tracked {
  const { number, title, url, state, updatedAt, comments } = data
  return { number, title, url, state, updatedAt, comments }
}
