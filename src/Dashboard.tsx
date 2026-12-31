import { useEffect, useState } from 'react'
import { Activity, ArrowUpRight, Footprints, Newspaper, RefreshCw, Sparkles } from 'lucide-react'
import { api } from './workflow'
import type { Issue } from './types'
import type { Notes } from './notes'
import { timeText } from './discovery'

type Story = { title: string; url: string; source: string; published: string }
type Source = { name: string; state: 'ok' | 'cached' | 'offline'; checked?: number }
type Feed = { items: Story[]; sources: Source[] }
const md = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' })
const day = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-')
const offset = (days: number) => {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return d
}

// Store one local calendar date per Issue per day, alongside its other account data.
export function activeDays(previous: string[] = []) {
  const today = day(new Date())
  return previous.at(-1) === today ? previous : [...previous.slice(-167), today]
}

function Heatmap({ issues, notes, personal = false }: { issues: Issue[]; notes: Notes; personal?: boolean }) {
  const [hint, setHint] = useState('')
  // GitHub returns the most recently updated items first. At busy times a
  // whole batch fits in one hour, so adapt the time scale without inventing data.
  const now = Date.now()
  const times = issues.filter(i => !i.demo).map(i => Date.parse(i.updatedAt))
    .filter(t => t <= now && now - t < 7 * 86400000)
  const oldest = Math.min(...times)
  const seconds = [5, 10, 15, 30, 60, 120, 300, 900, 1800, 3600].find(s => {
    const width = s * 1000
    return times.length && Math.floor(now / width) - Math.floor(oldest / width) < 168
  }) ?? 3600
  const interval = seconds * 1000
  const unit = seconds < 60 ? seconds + ' 秒' : seconds === 3600 ? '1 小时' : seconds / 60 + ' 分钟'
  const first = Math.floor(now / interval) - 167
  const cells = Array.from({ length: 168 }, (_, i) => {
    const date = personal ? offset(167 - (i % 24) * 7 - Math.floor(i / 24)) : new Date((first + i) * interval)
    return { date, count: 0, title: md.format(date) + (personal ? '' : ' ' + date.toTimeString().slice(0, seconds < 60 ? 8 : 5)) }
  })
  if (personal) {
    const byDate = new Map(cells.map(c => [day(c.date), c]))
    for (const n of Object.values(notes)) {
      if (n.issue.demo) continue
      const days = new Set(n.activeDays ?? [])
      for (const stamp of [n.work?.startedAt, n.work?.touched]) {
        if (stamp) days.add(day(new Date(stamp)))
      }
      for (const key of days) {
        const cell = byDate.get(key)
        if (cell) cell.count++
      }
    }
  } else {
    for (const t of times) {
      const cell = cells[Math.floor(t / interval) - first]
      if (cell) cell.count++
    }
  }
  const total = cells.reduce((n, c) => n + c.count, 0)
  const max = Math.max(4, ...cells.map(c => c.count))
  const caption = personal ? '近 24 周 · ' + cells.filter(c => c.count).length + ' 个活跃日'
    : total + ' 条推荐更新 · 每格 ' + unit
  return <section className={'pulse' + (personal ? ' personal-pulse' : '')}>
    <div className="board-head">
      <h2>{personal ? <Footprints /> : <Activity />}{personal ? '我的足迹' : 'Issue 热度'}</h2>
      <div className="levels" aria-hidden="true">少{[0, 1, 2, 3, 4].map(n => <i key={n} data-level={n} />)}多</div>
    </div>
    <div className="heat-cells" aria-label={caption} onMouseLeave={() => setHint('')}>
      {cells.map((c, i) => {
        const label = c.title + ' · ' + c.count + (personal ? ' 个任务' : ' 条更新')
        return <i key={i} data-level={Math.ceil(c.count / max * 4)} title={label}
          onMouseEnter={() => setHint(label)} onClick={() => setHint(label)} />
      })}
    </div>
    <div className="heat-caption"><span>{hint || caption}</span>
      <span>{personal ? md.format(offset(167)) + ' 至今' : cells[0].title.slice(0, 11) + ' 至今'}</span>
    </div>
  </section>
}

function Headlines({ topic, title }: { topic: 'open' | 'ai'; title: string }) {
  const [feed, setFeed] = useState<Feed>()
  const [error, setError] = useState('')
  const [retry, refresh] = useState(0)
  const [filter, setFilter] = useState('')
  useEffect(() => {
    const ctrl = new AbortController()
    function load() {
      if (document.hidden) return
      setError('')
      api<Feed>('news?topic=' + topic, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(18000)]))
        .then((data) => {
          if (ctrl.signal.aborted) return
          setFeed(data)
          setFilter(old => data.sources.some(s => s.name === old) ? old : '')
        })
        .catch(() => { if (!ctrl.signal.aborted) setError('资讯暂时不可用') })
    }
    load()
    const timer = window.setInterval(load, 15 * 60_000)
    document.addEventListener('visibilitychange', load)
    return () => { ctrl.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', load) }
  }, [topic, retry])
  const rows = feed?.items ?? []
  const visible = filter ? rows.filter(s => s.source === filter) : rows
  const delayed = feed?.sources.filter(s => s.state !== 'ok') ?? []
  const status = error || (feed && !rows.length ? '来源暂不可用' : '')
  const render = (item: Story) => <a key={item.url} href={item.url} target="_blank" rel="noreferrer" title={item.title}>
    <span>{item.title}</span>
    <small>{item.source} · <time dateTime={item.published}>{md.format(new Date(item.published))}</time></small>
    <ArrowUpRight size={15} />
  </a>
  return <section className="bulletin" aria-label={title}>
    <div className="board-head">
      <h2>{topic === 'ai' ? <Sparkles /> : <Newspaper />}{title}<small>{feed && visible.length}</small></h2>
      {(!!status || delayed.length > 0) && <button className="text-btn" onClick={() => refresh(n => n + 1)}>
        <RefreshCw size={13} />{status || '部分来源延迟'} · 重试</button>}
    </div>
    <nav className="news-sources" aria-label={title + '来源'}>
      <button aria-pressed={!filter} onClick={() => setFilter('')}>全部</button>
      {feed?.sources.map(s => <button key={s.name} aria-pressed={filter === s.name}
        title={s.checked ? '上次获取 ' + timeText(new Date(s.checked * 1000).toISOString()) : '无法连接'}
        onClick={() => setFilter(s.name)}>{s.name}{s.state === 'cached' ? '（缓存）' : s.state === 'offline' ? '（离线）' : ''}</button>)}
    </nav>
    {visible.length ? <div className="headline-list">{visible.map(render)}</div>
      : <p role="status">{status || (feed ? '该来源暂无资讯' : '正在获取最新资讯…')}</p>}
  </section>
}

export function NewsDesk() {
  return <div className="news-desk" id="news-desk" tabIndex={-1}>
    <Headlines topic="open" title="开源动态" />
    <Headlines topic="ai" title="AI 资讯" />
  </div>
}

export function Dashboard({ issues, notes }: { issues: Issue[]; notes: Notes }) {
  return <div className="home-board">
    <div className="board-row">
      <Heatmap issues={issues} notes={notes} />
      <Heatmap issues={issues} notes={notes} personal />
    </div>
  </div>
}
