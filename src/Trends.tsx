import { useEffect, useRef, useState } from 'react'
import { ArrowRight, CircleDot, ExternalLink, RefreshCw, Star, UsersRound } from 'lucide-react'
import { timeText } from './discovery'
import { api } from './workflow'
import { searchIssues, type SearchResult } from './search'
import './trends.css'

type Metric = 'issues' | 'stars'
type Period = 1 | 7 | 30
type Entry = { repo: string; url: string; count: number; actors: number; bins: number[] }
type Results = { startAt: string; endAt: string; stale: boolean; days: Period; metric: Metric; items: Entry[] }
export type TrendOptions = { days: Period; metric: Metric; multi: boolean }
const periods = [[1, '近一天'], [7, '近一周'], [30, '近一月']] as const
const cache = new Map<string, { until: number; data: Results }>()
const format = (n: number) => n.toLocaleString('en-US')

function Bars({ row, label }: { row: Entry; label: string }) {
  const peak = Math.max(1, ...row.bins)
  const unit = 120 / row.bins.length
  const summary = row.bins.map(format).join(' · ')
  return (
    <span className="trend-bars" title={label + '（从早到晚） ' + summary}>
      <svg viewBox="0 0 120 32" role="img" aria-label={label + '，从早到晚 ' + summary}>
        {row.bins.map((value, i) => {
          const height = Math.max(1, value / peak * 31)
          return <rect key={i} x={i * unit} y={32-height} rx={Math.min(2, unit/4)}
            width={unit * 0.76} height={height} opacity={value === peak ? 1 : value === 0 ? 0.18 : 0.58} />
        })}
      </svg>
    </span>
  )
}

export default function Trends({ options, change, open }: {
  options: TrendOptions
  change: (next: TrendOptions) => void
  open: (items: SearchResult) => void
}) {
  const { days, metric, multi } = options
  const key = metric + days
  const [round, retry] = useState(0)
  const [results, update] = useState<Results>()
  const [failed, fail] = useState('')
  const [target, searching] = useState('')
  const [lookupError, warn] = useState<{ repo: string; message: string }>()
  const request = useRef<AbortController | null>(null)
  const entry = cache.get(key)
  const data = results?.days === days && results.metric === metric ? results :
    entry && entry.until > Date.now() ? entry.data : undefined
  useEffect(() => {
    const ctrl = new AbortController()
    fail('')
    const hit = cache.get(key)
    if (hit && hit.until > Date.now()) {
      update(hit.data)
      return
    }
    update(undefined)
    api<Results>('trends?' + new URLSearchParams({ days: String(days), metric }), undefined,
      AbortSignal.any([ctrl.signal, AbortSignal.timeout(26000)]))
      .then((value) => {
        if (ctrl.signal.aborted) return
        if (value.days !== days || value.metric !== metric || !Array.isArray(value.items)) throw Error('榜单数据有误。')
        cache.set(key, { until: Date.now() + (value.stale ? 60000 : 300000), data: value })
        update(value)
      }).catch((e) => {
        if (!ctrl.signal.aborted) fail(e instanceof Error && e.name !== 'TimeoutError' ? e.message : '读取趋势超时。')
      })
    return () => ctrl.abort()
  }, [days, metric, key, round])
  useEffect(() => () => request.current?.abort(), [])

  function select(patch: Partial<TrendOptions>) {
    request.current?.abort()
    searching('')
    warn(undefined)
    change({ ...options, ...patch })
  }
  async function find(repo: string) {
    request.current?.abort()
    const ctrl = new AbortController()
    request.current = ctrl
    searching(repo)
    warn(undefined)
    try {
      const result = await searchIssues('repo:' + repo, ctrl.signal)
      if (!ctrl.signal.aborted) open(result)
    } catch (e) {
      if (!ctrl.signal.aborted) warn({ repo, message: e instanceof Error ? e.message : '无法读取开放的 Issue。' })
    } finally {
      if (request.current === ctrl && !ctrl.signal.aborted) searching('')
    }
  }
  const rows = data?.items.filter((row) => !multi || row.actors >= 5).slice(0, 30)
  const title = metric === 'issues' ? '新建 Issue' : '新增 Star'
  const frequency = days === 1 ? '每小时' : '每天'
  return (
    <main className="wrap trend-page">
      <div className="trend-heading">
        <div>
          <div className="eyebrow"><span />REPOSITORY TRENDS</div>
          <h1>仓库趋势</h1>
        </div>
        <div className="trend-period" role="group" aria-label="时间范围">
          {periods.map(([num, label]) => <button key={num} aria-pressed={num === days} onClick={() => select({ days: num })}>{label}</button>)}
        </div>
      </div>
      <div className="trend-tools">
        <div className="tabs" role="group" aria-label="趋势指标">
          <button aria-pressed={metric === 'issues'} onClick={() => select({ metric: 'issues' })}><CircleDot />新建 Issue</button>
          <button aria-pressed={metric === 'stars'} onClick={() => select({ metric: 'stars' })}><Star />新增 Star</button>
        </div>
        <label><input type="checkbox" checked={multi} onChange={(event) => select({ multi: event.target.checked })} />至少 5 个账号参与</label>
      </div>
      <section className="card trend-board" aria-label={title + '排行'}>
        <div className="trend-info">
          <span>按近 {days === 1 ? '24 小时' : days + ' 天'}{title}数排序 · 前 30 名</span>
          {data && <span title={timeText(data.startAt) + ' – ' + timeText(data.endAt)}>
            {data.stale && <strong>上次快照 · </strong>}截至 {timeText(data.endAt)}（本地时间）
          </span>}
        </div>
        {!data ? (
          <div role="status" className="trend-wait">
            {failed || '正在统计 GitHub 公开事件…'}
            {failed && <button className="btn" onClick={() => retry((n) => n+1)}><RefreshCw />重试</button>}
          </div>
        ) : !rows?.length ? (
          <p className="trend-wait">当前范围内暂无符合条件的仓库。</p>
        ) : (
          <table>
            <thead><tr><th>排名</th><th>公开仓库</th><th>{title}</th><th>参与账号</th><th>{frequency}变化</th><th>贡献机会</th></tr></thead>
            <tbody>{rows.map((row, i) => (
              <tr key={row.repo}>
                <td><span className="trend-index">{i+1}</span></td>
                <th scope="row"><a href={row.url} target="_blank" rel="noreferrer">{row.repo}<ExternalLink size={14} /></a>
                  {lookupError?.repo === row.repo && <p role="alert" className="trend-error">{lookupError.message}</p>}
                </th>
                <td className="trend-total"><strong>{format(row.count)}</strong></td>
                <td className="trend-actors"><UsersRound size={14} />{format(row.actors)}</td>
                <td><Bars label={frequency + title} row={row} /></td>
                <td>
                  <button className="text-btn" aria-label={'查看 ' + row.repo + ' 的开放 Issue'}
                    disabled={target === row.repo} onClick={() => void find(row.repo)}>
                    {target === row.repo ? '读取中…' : '查看 Issue'}<ArrowRight size={15} />
                  </button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <p className="trend-source">
        数据来自 ClickHouse 的 GitHub 公开事件镜像，可能延迟或包含自动化账号。
        {metric === 'issues' ? '按仓库与 Issue 编号去重，包含随后关闭的 Issue，不含 PR。' : '按加星事件去重，不扣除取消的 Star。'}
        查看 Issue 会打开该仓库当前开放的任务。
      </p>
    </main>
  )
}
