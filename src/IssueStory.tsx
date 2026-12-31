import { lazy, Suspense, useEffect, useEffectEvent, useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  CircleCheck,
  CircleDot,
  GitPullRequest,
  History,
  MessageSquare,
  RefreshCw,
  Target,
} from 'lucide-react'
import { dateText, timeText, type EventRow, type Thread } from './discovery'
import { problemBrief } from './brief'
import { externalRepo } from './recommend'
import type { Issue } from './types'
import { origins } from './Progress'
import { api, type StatusListener, type Work } from './workflow'

const MarkdownBody = lazy(() => import('./MarkdownBody'))
function Markup({ text, base }: { text: string; base: string }) {
  return (
    <Suspense fallback={<div className="issue-markdown">{text}</div>}>
      <MarkdownBody text={text} base={base} />
    </Suspense>
  )
}

function eventDate(date: string) {
  return date
    ? new Date(date).toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : ''
}

function commentEvent(issue: Issue): EventRow[] {
  return (issue.discussion ?? [])
    .slice()
    .reverse()
    .map((c) => ({
      ...c,
      kind: 'commented',
      createdAt: '',
    }))
}

const roles = { OWNER: '仓库所有者', MEMBER: '组织成员', COLLABORATOR: '协作者', CONTRIBUTOR: '贡献者' }

function Event({
  event,
  url,
  index,
  reporter,
}: {
  event: EventRow
  url: string
  index: number
  reporter?: string
}) {
  const comment = event.kind === 'commented'
  const Icon = comment ? MessageSquare : event.kind === 'cross-referenced' ? GitPullRequest : CircleDot
  return (
    <li id={'event-' + index} className={comment ? 'thread-comment' : 'thread-change'}>
      <Icon size={15} />
      <div>
        <div className="event-meta">
          {event.author && <strong>@{event.author}</strong>}
          {event.author && event.author === reporter && <span className="tag">提出者</span>}
          {event.association && <span className="tag">{roles[event.association]}</span>}
          {!comment && <span>{event.body}</span>}
          {event.createdAt && <time dateTime={event.createdAt}>{eventDate(event.createdAt)}</time>}
          {event.url && (
            <a href={event.url} target="_blank" rel="noreferrer">
              {comment ? '原评论' : '查看'}
              <ArrowUpRight size={12} />
            </a>
          )}
        </div>
        {comment && <Markup text={event.body} base={url} />}
      </div>
    </li>
  )
}

export function IssueStory({
  issue,
  work,
  refresh,
  refreshing,
  onStatus,
}: {
  issue: Issue
  work?: Work
  refresh?: () => void
  refreshing?: boolean
  onStatus: StatusListener
}) {
  const [thread, set] = useState<Thread>()
  const [page, changePage] = useState(1)
  const [error, fail] = useState('')
  const [loading, busy] = useState(!issue.demo)
  const [revision, retry] = useState(0)
  const [commentsOnly, filter] = useState(false)
  const [expanded, expand] = useState(false)
  const report = useEffectEvent((data?: Thread) => onStatus(issue, data))
  useEffect(() => {
    if (issue.demo) return
    const controller = new AbortController()
    busy(true)
    fail('')
    const params = new URLSearchParams({ repo: issue.repo, number: String(issue.number), page: String(page) })
    api<Thread>(
      'issue-status?' + params,
      undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]),
    )
      .then((data) => {
        if (data.repo.toLowerCase() !== issue.repo.toLowerCase() || data.number !== issue.number)
          throw Error('来源不匹配。')
        if (controller.signal.aborted) return
        if (Date.parse(data.updatedAt) < Date.parse(issue.updatedAt)) {
          set(undefined)
          fail('动态早于当前证据，请稍后再刷新。')
          return
        }
        set(data)
        report(data)
      })
      .catch((e) => {
        if (controller.signal.aborted) return
        fail(e.message)
        if (revision > 0 || page === 1) report()
      })
      .finally(() => {
        if (!controller.signal.aborted) busy(false)
      })
    return () => controller.abort()
  }, [issue.demo, issue.repo, issue.number, issue.updatedAt, page, revision])
  const body = thread?.body ?? issue.body
  const brief = useMemo(() => problemBrief(issue, body), [issue, body])
  const events =
    thread && (!thread.partial || thread.events.length || page > 1) ? thread.events : commentEvent(issue)
  const lastComment = [...events].reverse().find((e) => e.kind === 'commented' && e.body.trim())
  const activity = lastComment ?? events.at(-1)
  const quote = activity?.body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const reason =
    thread?.stateReason === 'completed'
      ? '已完成'
      : thread?.stateReason === 'not_planned'
        ? '暂无计划'
        : thread?.stateReason === 'duplicate'
          ? '重复问题'
          : ''
  const shown = commentsOnly ? events.filter((e) => e.kind === 'commented') : events
  const closed = work?.evidenceAlert === 'closed' || thread?.state === 'closed'
  const changed = work?.evidenceAlert === 'changed'
  const linked = [...(issue.prs ?? []), ...(issue.possiblePrs ?? [])]
  const via = work?.via ?? (issue.demo ? 'demo' : undefined)
  const isLong = body.length > 1250 || body.split('\n').length > 18
  function viewPage(next: number) {
    changePage(next)
    jump('thread')
  }
  function jump(target: string) {
    document.getElementById(target)?.scrollIntoView({ block: 'start' })
  }
  return (
    <div className="issue-story">
      <section className="card story-summary">
        <header>
          <Target />
          <h2>要解决什么</h2>
          <small>
            {via ? origins[via] : 'GitHub'} ·{' '}
            {work?.startedAt ? timeText(work.startedAt) + ' 加入' : '历史任务'}
          </small>
        </header>
        {thread && (thread.title !== issue.title || thread.assignees.join() !== issue.assignees.join()) && (
          <div className="thread-notice">
            {thread.title !== issue.title && <span>当前标题 · {thread.title}</span>}
            <span>当前负责人 · {thread.assignees.map((a) => '@' + a).join('、') || '未指派'}</span>
          </div>
        )}
        <div className="brief-content">
          <div>
            <b>问题</b>
            <p>{brief.problem}</p>
          </div>
          {brief.reproduction && (
            <div>
              <b>复现</b>
              <p>{brief.reproduction}</p>
            </div>
          )}
          {(brief.expected || !brief.criteria.length) && (
            <div>
              <b>目标</b>
              <p>{brief.expected || '未单列预期行为，请结合原文和讨论确认。'}</p>
            </div>
          )}
          {!!brief.criteria.length && (
            <div>
              <b>{brief.checklist ? '待办' : '验收'}</b>
              <ul>
                {brief.criteria.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          )}
          {activity && quote && (
            <div className="brief-activity">
              <b>{lastComment ? '讨论' : '动态'}</b>
              <div>
                <button
                  onClick={() => {
                    filter(false)
                    requestAnimationFrame(() => jump('event-' + events.indexOf(activity)))
                  }}
                >
                  {activity.author ? '@' + activity.author : 'GitHub'}
                  {thread?.author === activity.author && ' · 提出者'}
                  {activity.association && ' · ' + roles[activity.association]}
                  {activity.createdAt && ' · ' + timeText(activity.createdAt)}
                  <ArrowDown size={13} />
                </button>
                <span>{quote.length > 180 ? quote.slice(0, 180) + '…' : quote}</span>
              </div>
            </div>
          )}
        </div>
        <div className="story-links">
          <button onClick={() => jump('original')}>
            Issue 原文 <ArrowDown size={13} />
          </button>
          <button onClick={() => jump('thread')}>
            <MessageSquare size={14} />
            {thread?.comments ?? issue.comments} 条评论
          </button>
          {linked.length > 0 && (
            <button onClick={() => jump('related')}>
              <GitPullRequest size={14} />
              关联工作 {linked.length}
            </button>
          )}
          <button onClick={() => jump('draft')}>
            英文草稿 <ArrowDown size={13} />
          </button>
        </div>
      </section>
      <section className="card thread-source" id="original">
        <div className="thread-header">
          <span className={closed ? 'closed' : 'open'}>
            {closed ? <CircleCheck size={15} /> : <CircleDot size={15} />}
            {issue.demo ? '演示' : closed ? '已关闭' : thread ? '开放中' : '快照'}
          </span>
          {thread?.author ? <b>@{thread.author}</b> : <b>Issue 原文</b>}
          <span>{thread ? dateText(thread.createdAt) + ' 提出' : ''}</span>
          <span>{dateText(thread?.updatedAt ?? issue.updatedAt)} 更新</span>
          {!issue.demo && (
            <button className="text-btn" disabled={loading} onClick={() => retry((n) => n + 1)}>
              <RefreshCw size={14} className={loading ? 'spinning' : ''} />
              刷新动态
            </button>
          )}
        </div>
        {(changed || closed || issue.pending) && (
          <div className="thread-notice">
            {closed
              ? '这条 Issue 已关闭。' + (reason || '请先了解关闭原因，避免重复贡献。')
              : changed
                ? 'GitHub 有更新，提交前请重新核对证据。'
                : '负责人和 PR 尚未核实。'}
            {!closed && (
              <button className="text-btn" onClick={refresh} disabled={refreshing}>
                重新核实
              </button>
            )}
          </div>
        )}
        <div className="thread-pad">
          <div className="label-row">
            {(thread?.labels ?? issue.labels).map((l) => (
              <span className="tag" key={l}>
                {l}
              </span>
            ))}
          </div>
          <div className={isLong && !expanded ? 'cut-original' : ''}>
            <Markup text={body} base={issue.url} />
          </div>
          {isLong && (
            <button
              className="text-btn expand-source"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {expanded ? '收起原文' : '展开完整原文'}
            </button>
          )}
        </div>
      </section>
      {linked.length > 0 && (
        <section id="related" className="card related-work">
          <header>
            <GitPullRequest />
            <h2>相关 PR</h2>
          </header>
          {linked.map((pr) => (
            <a key={pr.url || pr.number} href={pr.url || undefined} target="_blank" rel="noreferrer">
              <b>#{pr.number}</b>
              <span>
                {externalRepo(issue, pr) && externalRepo(issue, pr) + ' · '}{pr.title}
                <small>{issue.prs?.includes(pr) ? pr.reference || '已关联' : '仅标题相似，待核实'}</small>
              </span>
              <em>{pr.state}</em>
            </a>
          ))}
        </section>
      )}
      <section id="thread" className="card issue-thread">
        <header>
          <History />
          <h2>讨论与变更</h2>
          <button aria-pressed={commentsOnly} onClick={() => filter(!commentsOnly)}>
            仅看评论
          </button>
        </header>
        {error && (
          <p className="thread-notice">
            未能读取完整时间线，当前显示已有记录。
            <button className="text-btn" onClick={() => retry((n) => n + 1)}>
              重试
            </button>
          </p>
        )}
        {thread?.partial && <p className="thread-notice">部分事件未返回，请到 GitHub 核对完整讨论。</p>}
        {!shown.length ? (
          <p className="no-event">
            {loading ? '正在读取讨论…' : commentsOnly ? '本页暂无评论' : '暂无更多动态'}
          </p>
        ) : (
          <ol>
            {shown.map((e, i) => (
              <Event key={i} index={events.indexOf(e)} reporter={thread?.author} event={e} url={issue.url} />
            ))}
          </ol>
        )}
        {(page > 1 || thread?.hasNext) && (
          <div className="thread-pages">
            <button className="btn" disabled={loading || page === 1} onClick={() => viewPage(page - 1)}>
              上一页
            </button>
            第 {thread?.page ?? page} 页
            <button className="btn" disabled={loading || !thread?.hasNext} onClick={() => viewPage(page + 1)}>
              下一页
            </button>
          </div>
        )}
      </section>
    </div>
  )
}
