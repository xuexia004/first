import { useEffect, useMemo, useState } from 'react'
import { Activity, ArrowUpRight, ChevronLeft, ChevronRight, Footprints, Newspaper, RefreshCw, Sparkles } from 'lucide-react'
import { api } from './workflow'
import type { Feed } from './feedCache'
import { localKey } from './model'
import { HOUR, readSample, sampleHours, shiftHours, startOfHour, type HourSample } from './hourlyHeat'
import type { Notes } from './notes'
import { timeText } from './discovery'

type Story = { title: string; url: string; source: string; published: string }
type Source = { name: string; state: 'ok' | 'cached' | 'offline'; checked?: number }
type NewsFeed = { items: Story[]; sources: Source[] }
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

function currentHour() {
  return startOfHour(Date.now())
}

function useHour() {
  const [hour, setHour] = useState(currentHour)
  useEffect(() => {
    let timer = 0
    function tick() {
      clearTimeout(timer)
      const next = currentHour()
      setHour(next)
      timer = window.setTimeout(tick, Math.max(100, next + HOUR - Date.now()))
    }
    tick()
    document.addEventListener('visibilitychange', tick)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', tick) }
  }, [])
  return hour
}

// Recommendation refreshes stay independent of the chart. Only a settled, current
// batch commits the hourly sample. A cold start can preview a partial batch.
function useHourlyHeat(feed: Feed | undefined, language: string, hour: number) {
  const key = localKey('heat:hourly:' + language)
  const [saved, save] = useState(() => {
    try { return readSample(localStorage.getItem(key), hour) }
    catch { return undefined }
  })
  const sample = useMemo(() => {
    if (!feed?.issues.length) return shiftHours(saved, hour)
    return sampleHours(saved, feed.issues, Date.now())
  }, [feed, saved, hour])
  useEffect(() => {
    if (!feed?.issues.length || feed.refreshing || feed.stale || saved === sample ||
        !(Date.parse(feed.fetchedAt) >= hour)) return
    save(sample)
    try { localStorage.setItem(key, JSON.stringify(sample)) }
    catch { /* Keep the current session usable without browser storage. */ }
  }, [feed, key, hour, saved, sample])
  return sample
}

function Heatmap({ sample, notes }: { sample: HourSample; notes?: Notes }) {
  const personal = !!notes
  const [focused, focus] = useState(sample.counts.length - 1)
  const cells = sample.counts.map((count, i) => {
    const date = personal ? offset(167 - (i % 24) * 7 - Math.floor(i / 24)) : new Date(sample.at - (167 - i) * HOUR)
    const title = md.format(date) + (personal ? '' : ' ' + date.toTimeString().slice(0, 5))
    return { date, title, count: personal ? 0 : count }
  })
  if (notes) {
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
  }
  const total = cells.reduce((n, c) => n + c.count, 0)
  const max = Math.max(4, ...cells.map(c => c.count))
  const caption = personal ? '近 24 周 · ' + cells.filter(c => c.count).length + ' 个活跃日'
    : '近 7 天 · ' + total + ' 条推荐更新 · 每格 1 小时'
  return <section className={'pulse' + (personal ? ' personal-pulse' : '')}>
    <div className="board-head">
      <h2>{personal ? <Footprints /> : <Activity />}{personal ? '我的足迹' : 'Issue 热度'}</h2>
      <div className="levels" aria-hidden="true">少{[0, 1, 2, 3, 4].map(n => <i key={n} data-level={n} />)}多</div>
    </div>
    <div className="heat-cells" role="group" aria-label={caption + '，方向键查看时段'}>
      {cells.map((c, i) => {
        const label = c.title + ' · ' + (personal ? c.count + ' 个任务' : c.count ? c.count + ' 条推荐更新' : '未采集到更新')
        return <i key={i} role="img" aria-label={label} tabIndex={i === focused ? 0 : -1}
          data-level={Math.ceil(c.count / max * 4)} data-tip={label}
          onFocus={() => focus(i)}
          onKeyDown={event => {
            const jump = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -24, ArrowDown: 24 }[event.key]
            if (!jump) return
            event.preventDefault()
            const neighbor = event.currentTarget.parentElement?.children[i + jump] as HTMLElement | undefined
            neighbor?.focus()
          }} />
      })}
    </div>
    <div className="heat-caption"><span>{caption}</span>
      <span>{personal ? md.format(offset(167)) + ' 至今' : cells[0].title + ' 至今'}</span>
    </div>
  </section>
}

const pageSize = 6
const week = 7 * 24 * HOUR

function Headlines({ topic, title }: { topic: 'open' | 'ai'; title: string }) {
  const [feed, setFeed] = useState<NewsFeed>()
  const [error, setError] = useState('')
  const [retry, refresh] = useState(0)
  const [filter, setFilter] = useState('')
  const [requested, setPage] = useState(1)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const ctrl = new AbortController()
    let busy = false
    function load() {
      if (document.hidden || busy) return
      busy = true
      setError('')
      api<NewsFeed>('news?topic=' + topic, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(18000)]))
        .then((data) => {
          if (ctrl.signal.aborted) return
          setFeed(data)
          setFilter(old => data.sources.some(s => s.name === old) ? old : '')
        })
        .catch(() => { if (!ctrl.signal.aborted) setError('资讯暂不可用') })
        .finally(() => { busy = false; if (!ctrl.signal.aborted) setNow(Date.now()) })
    }
    load()
    const timer = window.setInterval(load, 15 * 60_000)
    document.addEventListener('visibilitychange', load)
    return () => { ctrl.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', load) }
  }, [topic, retry])
  const rows = useMemo(() => (feed?.items ?? []).filter(item => {
    const age = now - Date.parse(item.published)
    return age >= 0 && age < week
  }), [feed, now])
  // Expire the oldest item even while an upstream refresh is failing.
  useEffect(() => {
    if (!rows.length) return
    const oldest = Math.min(...rows.map(item => Date.parse(item.published)))
    const id = window.setTimeout(() => setNow(Date.now()), Math.max(100, oldest + week - Date.now()))
    return () => clearTimeout(id)
  }, [rows])
  const visible = filter ? rows.filter(s => s.source === filter) : rows
  const count = Math.max(1, Math.ceil(visible.length / pageSize))
  const page = Math.min(requested, count)
  useEffect(() => { if (page !== requested) setPage(page) }, [page, requested])
  const start = (page - 1) * pageSize
  const delayed = feed?.sources.filter(s => s.state !== 'ok') ?? []
  const offline = feed?.sources.some(s => s.state === 'offline' && (!filter || s.name === filter))
  const empty = error || (offline ? '来源暂不可用' : feed ? '近 7 天暂无资讯' : '正在获取最新资讯…')
  function choose(source: string) {
    setFilter(source)
    setPage(1)
  }
  return <section className="bulletin" aria-label={title}>
    <div className="board-head">
      <h2>{topic === 'ai' ? <Sparkles /> : <Newspaper />}{title}<small>近 7 天</small></h2>
      {(!!error || delayed.length > 0) && <button className="text-btn" onClick={() => refresh(n => n + 1)}>
        <RefreshCw size={13} />{error || '部分来源延迟'} · 重试</button>}
    </div>
    <nav className="news-sources" aria-label={title + '来源'}>
      <button aria-pressed={!filter} onClick={() => choose('')}>全部</button>
      {feed?.sources.map(s => <button key={s.name} aria-pressed={filter === s.name}
        data-tip={s.checked ? '上次获取 ' + timeText(new Date(s.checked * 1000).toISOString()) : '无法连接'}
        onClick={() => choose(s.name)}>{s.name}{s.state === 'cached' ? '（缓存）' : s.state === 'offline' ? '（离线）' : ''}</button>)}
    </nav>
    <div className="headline-list">
      {visible.length ? visible.slice(start, start + pageSize).map(item =>
        <a key={item.url} href={item.url} target="_blank" rel="noreferrer" data-tip={item.title + '\n' + item.source + ' · ' + timeText(item.published)}>
          <span>{item.title}</span>
          <small>{item.source} · <time dateTime={item.published}>{md.format(new Date(item.published))}</time></small>
          <ArrowUpRight size={15} />
        </a>) : <p role="status">{empty}</p>}
    </div>
    <div className="news-pages" role="group" aria-label={title + '分页'}>
      <span aria-live="polite">{visible.length ? `${start + 1}–${Math.min(start + pageSize, visible.length)} / ${visible.length} 条` : '0 条'}</span>
      <button aria-label={title + '上一页'} disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
      <b>{page} / {count}</b>
      <button aria-label={title + '下一页'} disabled={page === count} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
    </div>
  </section>
}

export function NewsDesk() {
  return <div className="news-desk" id="news-desk" tabIndex={-1}>
    <Headlines topic="open" title="开源动态" />
    <Headlines topic="ai" title="AI 资讯" />
  </div>
}

export function Dashboard({ feed, language, notes, folded }: {
  feed?: Feed; language: string; notes: Notes; folded: boolean
}) {
  const hour = useHour()
  const sample = useHourlyHeat(feed, language, hour)
  if (folded) return null
  return <div className="home-board">
    <div className="board-row">
      <Heatmap sample={sample} />
      <Heatmap sample={sample} notes={notes} />
    </div>
  </div>
}
