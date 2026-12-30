import assert from 'node:assert/strict'
import test from 'node:test'
import { decideSync, getRecords, mergeNote, projectNote, putRecord, sameReplica, type NoteRecord } from '../src/cloudSync.ts'
import { demoIssues } from '../src/demo.ts'
import type { Note } from '../src/model'

const issue = demoIssues[0]
const key = 'demo:' + issue.repo + '#' + issue.number
const note: Note = { issue, saved: true, verified: [0, 2], draft: 'first', work: { step: 1, summary: 'plan' } }
const session = { user: { id: 'one', login: 'student' }, csrf: 'bound-to-session' }
const record = (version: number, value: Note | null = note): NoteRecord => ({ kind: 'note', key, version, value })
const base = record(1)

test('note projection excludes local source, patches, command history, logs and unknown nested fields', () => {
  const local = {
    ...note,
    issue: { ...issue, future: 'private', discussion: [{ author: 'a', body: 'text', url: '', token: 'private' }] },
    work: {
      ...note.work, original: 'private', edited: 'private', path: 'private', command: 'private',
      graph: { summary: 'private graph', nodes: [{ snippet: 'private snippet' }] } as unknown as import('../src/graphTypes').GraphReport,
      otherFiles: [{ path: 'private.py', original: 'private source', edited: 'private edit', url: 'private URL' }],
      check: { patch: 'private', paths: ['private', 'private.py'] }, before: 'private', after: 'private', outcome: 'pass',
      pr: {
        title: 'contribution', body: 'published body', previousBody: 'private', memo: 'follow up',
        localReview: { sourceTitle: 'contribution', sourceBody: 'published body', titleZh: '仅本地', bodyZh: 'private' },
        bodyBasis: { summary: 'summary', verification: 'Verification', run: 1, future: 'private' },
        tracked: { number: 1, title: 'title', state: 'open', comments: 1, url: '', updatedAt: '', token: 'private' },
      },
    },
  } as Note
  const shared = projectNote(local)!
  assert.doesNotMatch(JSON.stringify(shared), /private/)
  assert.equal(shared.work?.pr?.tracked?.number, 1)
  assert.equal(shared.work?.pr?.body, 'published body')
  assert.equal(shared.work?.pr?.memo, 'follow up')
  assert.deepEqual(shared.verified, [0, 2])
  const next = { ...shared, draft: 'other', work: { ...shared.work, summary: 'remote' } }
  const merged = mergeNote(local, next)
  assert.equal(merged?.work?.check?.patch, 'private')
  assert.equal(merged?.work?.original, 'private')
  assert.deepEqual(merged?.work?.otherFiles, local.work?.otherFiles)
  assert.deepEqual(merged?.work?.check?.paths, local.work?.check?.paths)
  assert.equal(mergeNote(undefined, next)?.work?.otherFiles, undefined)
  assert.equal(merged?.work?.pr?.previousBody, 'private')
  assert.equal(merged?.work?.pr?.localReview?.titleZh, '仅本地')
  assert.deepEqual(projectNote(merged), next)
  assert.equal(mergeNote(undefined, next)?.work?.outcome, undefined)
})

test('PR bodies without a public draft basis stay local after a remote update', () => {
  const local: Note = { ...note, work: { ...note.work, pr: { body: 'command history', title: 'PR' } } }
  assert.deepEqual(projectNote(local)?.work?.pr, { title: 'PR' })
  const merged = mergeNote(local, note)
  assert.equal(merged?.work?.pr?.previousBody, 'command history')
  assert.deepEqual(projectNote(merged), note)
})

test('status warnings and numbered PR memos sync, while test recovery stays on this device', () => {
  const local: Note = {
    ...note,
    work: {
      evidenceAlert: 'closed',
      previousRun: { command: 'private-command', before: 'private-before', after: 'private-after' },
      pr: { memoHistory: [{ number: 72, memo: 'Review formatting' }] },
    },
  }
  const shared = projectNote(local)!
  assert.equal(shared.work?.evidenceAlert, 'closed')
  assert.deepEqual(shared.work?.pr?.memoHistory, local.work?.pr?.memoHistory)
  assert.doesNotMatch(JSON.stringify(shared), /private/)
  const fresh = mergeNote(local, note)!
  assert.equal(fresh.work?.evidenceAlert, undefined)
  assert.deepEqual(fresh.work?.previousRun, local.work?.previousRun)
})

test('version guards ignore delayed responses and handle jsonb key ordering', () => {
  const reordered = { work: { summary: 'plan', step: 1 as const }, draft: 'first', saved: true, verified: [0, 2], issue }
  assert.equal(decideSync(note, true, base, record(2, reordered)), 'ack')
  assert.equal(decideSync(note, false, record(3), record(2, null)), 'skip')
  assert.equal(decideSync({ ...note, draft: 'new local' }, true, base, base), 'push')
  assert.equal(decideSync(note, true, undefined, record(0, null)), 'push')
  assert.equal(decideSync(undefined, false, undefined, base), 'pull')
  assert.equal(decideSync({ ...note, work: { ...note.work, before: 'local only' } }, true, base, base), 'ack')
})

test('competing edits and deletion of private evidence need a decision, navigation alone does not', () => {
  const edit = { ...note, draft: 'A' }
  const competing = record(2, { ...note, draft: 'B' })
  const navigated = { ...note, work: { ...note.work, step: 3 as const, touched: 'now' } }
  const withLogs = { ...note, work: { ...note.work, before: 'private' } }
  assert.equal(decideSync(edit, true, base, competing), 'conflict')
  assert.equal(decideSync(undefined, true, base, competing), 'conflict')
  assert.equal(decideSync(edit, true, base, record(2, null)), 'conflict')
  assert.equal(decideSync(withLogs, false, base, record(2, null)), 'conflict')
  assert.equal(decideSync(note, false, base, record(2, null)), 'pull')
  assert.equal(decideSync(navigated, true, base, competing), 'pull')
  assert.equal(decideSync(edit, true, base, record(2, navigated)), 'push')
  assert.equal(decideSync(undefined, true, base, base), 'push')
})

test('GET and conditional PUT send the current CSRF token and honor version conflicts', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/sync')
    assert.equal(options.headers['X-CSRF-Token'], session.csrf)
    assert.equal(options.cache, 'no-store')
    if (options.method === 'GET') return Response.json({ records: [base] })
    assert.equal(options.method, 'PUT')
    assert.deepEqual(JSON.parse(options.body), base)
    return Response.json({ current: record(2) }, { status: 409 })
  })
  assert.deepEqual(await getRecords(session), [base])
  assert.deepEqual(await putRecord(session, base), { record: record(2), conflict: true })
  assert.equal(fetch.mock.callCount(), 2)
})

test('discard aborted, malformed and wrong-key server responses', async (t) => {
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ records: [{ ...base, key: 'other' }] }))
  await assert.rejects(getRecords(session))
  fetch.mock.mockImplementation(async () => Response.json({ ...record(2), key: 'other' }))
  await assert.rejects(putRecord(session, base))
  fetch.mock.mockImplementation(async () => Response.json(base))
  await assert.rejects(putRecord(session, base))
  fetch.mock.mockImplementation(async () => {
    controller.abort()
    return Response.json({ records: [base] })
  })
  await assert.rejects(getRecords(session, controller.signal), { name: 'AbortError' })
})

test('confirm a possible restore without replaying an ETag or trusting a reused version', async (t) => {
  const device = { ...session }
  const replaced = record(1, { ...note, draft: 'other' })
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ records: [base] }, { headers: { ETag: '"before-restore"' } }))
  await getRecords(device)
  fetch.mock.mockImplementation(async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], undefined)
    return Response.json({ records: [replaced] })
  })
  assert.deepEqual(await getRecords(device, undefined, false, true), [replaced])
  assert.equal(sameReplica(base, replaced), false)
  assert.equal(sameReplica(base, record(2)), false)
  assert.equal(sameReplica(base, record(1, null)), false)
  assert.equal(sameReplica(base, record(1, { draft: note.draft, ...note })), true)
})

test('conditional GET replays all record kinds only inside its own session', async (t) => {
  const records = [base, { kind: 'profile', key: 'preferences', version: 1, value: { skills: ['TS'] } }]
  const etag = 'W/"session-1"'
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], undefined)
    return Response.json({ records }, { headers: { ETag: etag } })
  })
  assert.deepEqual(await getRecords(session), records)
  fetch.mock.mockImplementation(async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], etag)
    return new Response(null, { status: 304 })
  })
  assert.deepEqual(await getRecords(session), records)
  fetch.mock.mockImplementation(async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], undefined)
    return Response.json({ records: [] })
  })
  assert.deepEqual(await getRecords({ ...session, csrf: 'new-session' }), [])
  assert.deepEqual(await getRecords({ ...session, user: { id: 'two', login: 'another' } }), [])
})

test('Pi chat snapshots require device opt-in and cannot reuse an ETag from another sharing scope', async (t) => {
  const device = { ...session }
  const records = [base, { kind: 'conversation', key: 'overview', version: 1, value: { turns: [] } }]
  const calls = [false, true, true, false]
  let count = 0
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const i = count++
    assert.equal(options.headers['X-Omit-Conversations'], calls[i] ? undefined : '1')
    if (i === 2) {
      assert.equal(options.headers['If-None-Match'], '"with-chat"')
      return new Response(null, { status: 304 })
    }
    assert.equal(options.headers['If-None-Match'], undefined)
    // Also verify opt-out when connected to an older server that returns chats.
    return Response.json({ records }, { headers: { ETag: calls[i] ? '"with-chat"' : '"without-chat"' } })
  })
  assert.deepEqual(await getRecords(device), [base])
  assert.deepEqual(await getRecords(device, undefined, true), records)
  assert.deepEqual(await getRecords(device, undefined, true), records)
  assert.deepEqual(await getRecords(device, undefined, false), [base])
})
