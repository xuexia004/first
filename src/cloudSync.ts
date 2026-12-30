import type { Note } from './model'
import type { PullReference } from './types'
import type { Work } from './workflow'

export type ActiveSession = { user: { id: string; login: string }; csrf: string; ended?: AbortSignal }
export type CloudRecord = {
  kind: 'note' | 'profile' | 'conversation'
  key: string
  version: number
  value: object | null
}
export type CloudStatus = 'idle' | 'pending' | 'syncing' | 'synced' | 'offline' | 'conflict' | 'error'

function validRecord(record: CloudRecord) {
  if (!record || !['note', 'profile', 'conversation'].includes(record.kind) ||
    typeof record.key !== 'string' || !record.key ||
    !Number.isSafeInteger(record.version) || record.version < 0 ||
    typeof record.value !== 'object' || Array.isArray(record.value)) return false
  if (record.kind === 'note' && record.value) {
    const issue = (record.value as Note).issue
    if (typeof issue?.repo !== 'string' || !Number.isSafeInteger(issue.number)) return false
    return record.key === (issue.demo ? 'demo:' : '') + issue.repo.toLowerCase() + '#' + issue.number
  }
  return true
}

// No persistent HTTP cache. Even two successive sessions for the same user
// need separate snapshots and CSRF tokens.
type Snapshot = { csrf: string; owner: string; sharing: boolean; etag: string; records: CloudRecord[] }
const snapshots = new WeakMap<ActiveSession, Snapshot>()
export class RejectedRecord extends Error {}

async function request(
  session: ActiveSession, signal?: AbortSignal, record?: CloudRecord, cached?: Snapshot, sharing = false,
) {
  const signals = [AbortSignal.timeout(20000)]
  if (signal) signals.push(signal)
  if (session.ended) signals.push(session.ended)
  const active = AbortSignal.any(signals)
  active.throwIfAborted()
  const response = await fetch('/api/sync', {
    method: record ? 'PUT' : 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      'X-CSRF-Token': session.csrf,
      ...(record && { 'Content-Type': 'application/json' }),
      ...(cached && { 'If-None-Match': cached.etag }),
      ...(!record && !sharing && { 'X-Omit-Conversations': '1' }),
    },
    body: record && JSON.stringify(record),
    signal: active,
  })
  active.throwIfAborted()
  if (response.status === 401 || response.status === 403) {
    snapshots.delete(session)
    window.dispatchEvent(new Event('contriblens:session-ended'))
    throw Error('登录已过期')
  }
  if (cached && response.status === 304) return { data: cached, etag: cached.etag, conflict: false }
  if (record && [413, 422].includes(response.status)) throw new RejectedRecord('同步记录超过限制或格式不正确')
  const conflict = !!record && response.status === 409
  if (!response.ok && !conflict) throw Error('同步服务暂时不可用')
  const data = await response.json()
  active.throwIfAborted()
  return { data, conflict, etag: response.headers.get('ETag') }
}

export async function getRecords(
  session: ActiveSession, signal?: AbortSignal, sharing = false, fresh = false,
): Promise<CloudRecord[]> {
  const saved = fresh ? undefined : snapshots.get(session)
  const cached = saved?.csrf === session.csrf && saved.owner === session.user.id && saved.sharing === sharing
    ? saved : undefined
  if (!cached) snapshots.delete(session)
  const { data, etag } = await request(session, signal, undefined, cached, sharing)
  if (cached && data === cached) return cached.records
  if (!Array.isArray(data?.records) || !data.records.every(validRecord)) throw Error('无效的同步数据')
  const records: CloudRecord[] = sharing ? data.records : data.records.filter((r: CloudRecord) => r.kind !== 'conversation')
  if (etag) snapshots.set(session, { csrf: session.csrf, owner: session.user.id, sharing, etag, records })
  else snapshots.delete(session)
  return records
}

export async function putRecord(session: ActiveSession, record: CloudRecord, signal?: AbortSignal) {
  const { data, conflict } = await request(session, signal, record)
  const result: CloudRecord = conflict ? data?.current : data
  if (!validRecord(result) || result.kind !== record.kind || result.key !== record.key ||
    (!conflict && result.version <= record.version)) throw Error('无效的同步版本')
  return { record: result, conflict }
}

function pick<T extends object, K extends keyof T>(source: T, keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined)
    .map((key) => [key, source[key]])) as Pick<T, K>
}

function publicPR(pr: PullReference) {
  return pick(pr, ['number', 'title', 'url', 'state', 'reference'])
}

// Project at the trust boundary. Newly added fields are device-only by default.
// Legacy PR bodies predate the separation of command output from public drafts.
export function projectNote(note?: Note): Note | null {
  if (!note) return null
  const { issue, work } = note
  const result: Note = {
    ...pick(note, ['saved', 'verified', 'draft', 'via', 'activeDays']),
    issue: {
      ...pick(issue, ['repo', 'number', 'title', 'body', 'labels', 'updatedAt', 'comments',
        'assignees', 'url', 'language', 'summary', 'suggestion', 'demo', 'pending']),
      prs: issue.prs?.map(publicPR) ?? null,
      discussion: issue.discussion?.map((item) => pick(item, ['author', 'body', 'url'])) ?? null,
    },
  }
  if (issue.possiblePrs) result.issue.possiblePrs = issue.possiblePrs.map(publicPR)
  if (issue.prCheck) result.issue.prCheck = pick(issue.prCheck, ['timeline', 'open'])
  if (work) {
    result.work = pick(work, ['step', 'touched', 'summary', 'startedAt', 'via', 'archived', 'evidenceAlert'])
    const pr = work.pr
    if (pr) {
      const shared = pick(pr, ['title', 'fork', 'head', 'memo']) as NonNullable<Work['pr']>
      if (pr.memoHistory) shared.memoHistory = pr.memoHistory.map((row) => pick(row, ['number', 'memo']))
      if (pr.tracked) shared.tracked = pick(pr.tracked, ['number', 'title', 'url', 'state', 'updatedAt', 'comments'])
      if (pr.bodyBasis && pr.body !== undefined) {
        shared.body = pr.body
        shared.bodyBasis = pick(pr.bodyBasis, ['summary', 'verification', 'run'])
      }
      if (Object.keys(shared).length) result.work.pr = shared
    }
  }
  return result
}

function privateWork(work: Work) {
  const { step, touched, summary, pr, via, archived, startedAt, evidenceAlert, ...privateFields } = work
  const previousBody = pr?.previousBody ?? (pr?.bodyBasis ? undefined : pr?.body)
  const localReview = pr?.localReview
  if (previousBody === undefined && !localReview) return privateFields
  return { ...privateFields, pr: {
    ...(previousBody !== undefined && { previousBody }),
    ...(localReview && { localReview }),
  } }
}

// Keep local evidence attached to the local workspace. In particular, another
// device must repeat checks before it can claim to have verified a patch.
export function mergeNote(local?: Note, remote?: Note): Note | undefined {
  if (!local?.work || !remote?.work) return remote
  const privateFields: Work = privateWork(local.work)
  const work = { ...privateFields, ...remote.work }
  if (privateFields.pr) work.pr = { ...privateFields.pr, ...remote.work.pr }
  return { ...remote, work }
}

function canonical(note?: Note | null, ignoreNavigation = false) {
  if (!note) return null
  // PostgreSQL jsonb reorders keys. Array order remains significant.
  return JSON.stringify(note, (key, value) => {
    if (ignoreNavigation && (key === 'step' || key === 'touched')) return undefined
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]))
  })
}

export type NoteRecord = CloudRecord & { kind: 'note'; value: Note | null }
export type CloudConflict = { local?: Note; incoming: NoteRecord; rollback?: NoteRecord }

export function sameReplica(a: NoteRecord | undefined, b: NoteRecord) {
  return a?.version === b.version && canonical(a.value) === canonical(b.value)
}

// Reconcile the common ancestor, the current device and the server. Stage
// navigation alone shouldn't cause a conflicting edit to a substantive draft.
export function decideSync(local: Note | undefined, dirty: boolean, base: NoteRecord | undefined, incoming: NoteRecord) {
  if (base && base.version > incoming.version) return 'skip'
  const shared = projectNote(local)
  if (canonical(shared) === canonical(incoming.value)) return 'ack'
  if (base?.version === incoming.version || !incoming.version) return dirty ? 'push' : 'skip'
  const ancestor = canonical(base?.value, true)
  if (dirty && canonical(shared, true) !== ancestor && canonical(shared, true) !== canonical(incoming.value, true)) {
    if (canonical(incoming.value, true) === ancestor) return 'push'
    return 'conflict'
  }
  if (!incoming.value?.work && local?.work && JSON.stringify(privateWork(local.work)) !== '{}') return 'conflict'
  return 'pull'
}
