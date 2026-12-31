import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Bot, CheckCheck, ChevronDown, MessageSquare, RefreshCw, UserRound } from 'lucide-react'
import type { Issue } from './types'
import { entries, labels, messageLink, outcomes, sources, unread, type Entry, type Source } from './feedback'
import { feedbackKey, readMessages, requestPage, useFeedback } from './feedbackStore'
import './feedback.css'

const MarkdownBody = lazy(() => import('./MarkdownBody'))
const role: Record<string, string> = { OWNER: '仓库所有者', MEMBER: '组织成员', COLLABORATOR: '协作者' }
const date = (at: string | number) => new Date(at).toLocaleString('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

type Target = { issue: Issue; pr?: number }
type Filter = Source | 'all' | 'unread'

function Reply({ issue, pr, item, parent, fresh }: Target & { item: Entry; parent?: Entry; fresh: boolean }) {
  const [expanded, expand] = useState(false)
  const url = messageLink(issue.repo, issue.number, pr, item)
  const review = item.source === 'review'
  const label = review ? (item.bot ? '自动评审' : '人工评审') : labels[item.source]
  const text = item.body.replace(/<\/?(?:details|summary|strong)\b[^>]*>/gi, '').trim()
  const intro = item.body.split(/<details\b/i)[0].trim() || text
  const short = intro.length > 430 ? intro.slice(0, 425) + '…' : intro
  const line = item.line || item.originalLine
  return (
    <article className={'feedback-item' + (fresh ? ' is-new' : '')} aria-label={label + ' · ' + item.author}>
      <div className="feedback-meta">
        {item.bot ? <Bot size={15} aria-label="机器人" /> : <UserRound size={14} />}
        <b dir="auto">{item.author}</b>
        {!item.bot && Object.hasOwn(role, item.association) && <span>{role[item.association]}</span>}
        <span>{label}</span>
        {review && item.state && <strong className={'decision-' + item.state}>{outcomes[item.state]}</strong>}
        <a href={url} target="_blank" rel="noreferrer" aria-label={'在 GitHub 查看' + label + ' · ' + item.author}>
          {item.updatedAt !== item.createdAt && '已编辑 '}<time dateTime={item.updatedAt}>{date(item.updatedAt)}</time>
          <ArrowUpRight size={13} />
        </a>
      </div>
      {item.path && <div className="feedback-file">{item.path}{line ? ':' + line : ''}{!item.line && line ? '（原行号）' : ''}</div>}
      {item.parent && <a className="feedback-parent" target="_blank" rel="noreferrer"
        href={url.split('#')[0] + '#discussion_r' + item.parent}>
        回复{parent ? ' @' + parent.author + ' · ' + parent.body.slice(0, 100) : '原行内意见'} ↗
      </a>}
      {text && <Suspense fallback={<div>{short}</div>}>
        <MarkdownBody text={expanded ? text : short} base={url} />
      </Suspense>}
      {short !== text && <button className="text-btn" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? '收起正文' : '展开全文'}</button>}
      {item.truncated && <a className="feedback-full" href={url} target="_blank" rel="noreferrer">在 GitHub 阅读余下内容 ↗</a>}
    </article>
  )
}

export function Feedback({ issue, pr, busy, refresh }: Target & { busy: boolean; refresh?: () => void }) {
  const key = feedbackKey(issue, pr)
  const { snapshot, temporary } = useFeedback(key)
  const [filter, choose] = useState<Filter>('all')
  const [count, show] = useState(6)
  const [loading, load] = useState<Source>()
  const [error, fail] = useState('')
  const controller = useRef<AbortController | null>(null)
  const list = useMemo(() => entries(snapshot), [snapshot])
  const fresh = snapshot ? list.filter(m => unread(snapshot, m)) : []
  const rows = filter === 'all' ? list : filter === 'unread' ? fresh : list.filter(m => m.source === filter)
  const kinds: readonly Source[] = pr ? sources : ['issue']
  useEffect(() => () => controller.current?.abort(), [key])
  function switchTo(kind: Filter) {
    choose(kind)
    show(6)
    fail('')
  }
  async function more(kind: Source) {
    const ctrl = new AbortController()
    controller.current = ctrl
    load(kind)
    fail('')
    try {
      await requestPage(issue, pr, kind, ctrl.signal, snapshot)
      if (!ctrl.signal.aborted) show(n => n + 6)
    } catch {
      if (!ctrl.signal.aborted) fail('下一页暂时无法读取，已保留当前内容。')
    } finally {
      if (!ctrl.signal.aborted) load(undefined)
    }
  }
  const missing = snapshot?.failed ?? []
  const partial = kinds.filter(k => snapshot?.parts[k]?.more)
  const remaining = partial.filter(k => filter === 'all' || filter === 'unread' || filter === k)
  return <section className="feedback" aria-label="回复与评审">
    <div className="feedback-head">
      <MessageSquare size={16} /><h3>{pr ? '回复与评审' : 'Issue 留言'}</h3>
      {snapshot && <span>上次核对 {date(snapshot.at)}</span>}
      {refresh && <button className="text-btn" disabled={busy} onClick={refresh}><RefreshCw size={14} />刷新</button>}
    </div>
    {snapshot && <>
      <div className="feedback-tabs" role="group" aria-label="筛选回复">
        {(['all', 'unread', ...(pr ? kinds : [])] as Filter[]).map(kind => {
          const value = kind === 'all' ? list.length : kind === 'unread' ? fresh.length : snapshot.parts[kind]?.items.length
          return <button key={kind} aria-pressed={filter === kind} onClick={() => switchTo(kind)}>
            {kind === 'all' ? '全部' : kind === 'unread' ? '未读' : labels[kind]} <span>{value ?? '—'}</span>
          </button>
        })}
      </div>
      {missing.map(k => <p role="status" key={k} className="feedback-warning">
        {labels[k]}暂时无法核实{snapshot.parts[k] ? '，保留 ' + date(snapshot.parts[k]!.checked) + ' 的记录' : ''}。
      </p>)}
      {partial.length > 0 && <p className="feedback-warning">仅统计已加载的内容。{partial.some(k =>
        !snapshot.parts[k]?.last) && '还有后续页未读取。'}</p>}
      {temporary && <p role="alert">浏览器无法保存回复，当前仅在本页可用。</p>}
      <div className="feedback-list" key={filter}>
        {rows.slice(0, count).map(item => <Reply key={item.key + item.updatedAt} item={item}
          parent={item.parent ? list.find(m => m.source === 'inline' && m.id === item.parent) : undefined}
          issue={issue} pr={pr} fresh={unread(snapshot, item)} />)}
        {!rows.length && <p className="feedback-empty">{filter === 'unread' ? '当前记录已读完' :
          missing.length || remaining.length ? '已加载的记录中没有匹配内容' : '暂无' + (filter === 'all' ? '回复或评审' : labels[filter])}</p>}
        {rows.length > count ? <button className="text-btn" onClick={() => show(count + 6)}>
          <ChevronDown size={14} />显示更多（还有 {rows.length - count} 条）</button> :
          remaining.map(k => <button className="text-btn" key={k} disabled={busy || !!loading} onClick={() => more(k)}>
            {loading === k ? '加载中…' : '继续加载' + labels[k]}</button>)}
        {error && <p role="alert">{error}</p>}
      </div>
      {rows.some(m => unread(snapshot, m)) && <button className="text-btn feedback-read" onClick={() => {
        void readMessages(key, rows)
        if (filter === 'unread') switchTo('all')
      }}><CheckCheck size={15} />{filter === 'all' || filter === 'unread' ? '全部标为已读' : '本类标为已读'}</button>}
    </>}
    {busy && <p role="status">正在核对 GitHub 回复…</p>}
    {!busy && !snapshot && <p role="status">尚未取得回复记录。</p>}
  </section>
}

export function ReplyCount({ issue, pr }: Target) {
  const { snapshot } = useFeedback(feedbackKey(issue, pr))
  if (!snapshot) return null
  const rows = entries(snapshot)
  const n = rows.filter(m => unread(snapshot, m)).length
  const pending = snapshot.failed.length > 0
  return <span className={n ? 'feedback-badge' : ''}>
    {n ? n + ' 未读' + (pending ? ' · 待核实' : '') : pending ? '待核实' : rows.length}
  </span>
}
