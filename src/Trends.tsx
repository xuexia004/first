import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronLeft, ChevronRight, CircleDot, ExternalLink, Github, RefreshCw, Star, TrendingUp } from 'lucide-react'
import { dateText, timeText } from './discovery'
import { Select } from './SelectMenu'
import { api } from './workflow'
import { languages, searchIssues, type SearchResult } from './search'
import { cachedBoard, freshBoard, lastPage, pageSize, ranges, ranking, readBoard, saveBoard,
  type EventRow, type Project, type Snapshot, type TrendOptions } from './trendData'
import './trends.css'

export type { TrendOptions } from './trendData'
const periods = [[1, '近一天'], [7, '近一周'], [30, '近一月']] as const
const metrics = [['total', 'Star 总榜', Star], ['stars', '新增 Star', TrendingUp], ['issues', '新建 Issue', CircleDot]] as const
const format = (n: number) => n.toLocaleString('en-US')

function Bars({ row, label }: { row: EventRow; label: string }) {
  const peak = Math.max(1, ...row.bins)
  const unit = 120 / row.bins.length
  const summary = row.bins.map(format).join(' · ')
  return (
    <span className="trend-bars" data-tip={label + '（从早到晚） ' + summary}>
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

function useBoard(key: string) {
  const [round, retry] = useState(0)
  const [state, set] = useState<{ key: string; entry?: Snapshot; busy?: boolean; error?: string }>({ key: '' })
  useEffect(() => {
    const entry = cachedBoard(key)
    if (entry && freshBoard(entry)) {
      set({ key, entry })
      return
    }
    const ctrl = new AbortController()
    set({ key, entry, busy: true })
    api(key, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(26000)]))
      .then((value) => {
        if (!ctrl.signal.aborted) set({ key, entry: saveBoard(key, readBoard(key, value)) })
      }).catch((e) => {
        if (!ctrl.signal.aborted) set({ key, entry, error: e instanceof Error && e.name !== 'TimeoutError' ? e.message : '读取热榜超时。' })
      })
    return () => ctrl.abort()
  }, [key, round])
  const current = state.key === key ? state : { entry: cachedBoard(key), busy: true, error: undefined }
  return { ...current, retry: () => retry(n => n+1) }
}

export default function Trends({ options, change, open }: {
  options: TrendOptions
  change: (next: TrendOptions) => void
  open: (items: SearchResult) => void
}) {
  const { days, metric, multi } = options
  const { key, page, range, language } = ranking(options)
  const { entry, busy, error, retry } = useBoard(key)
  const data = entry?.board
  const [target, searching] = useState('')
  const [lookupError, warn] = useState<{ repo: string; message: string }>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  function select(patch: Partial<TrendOptions>) {
    request.current?.abort()
    searching('')
    warn(undefined)
    change({ ...options, ...patch })
    if (patch.page && patch.page !== page) window.scrollTo(0, 0)
  }
  async function find(repo: string) {
    request.current?.abort()
    const ctrl = new AbortController()
    request.current = ctrl
    searching(repo)
    warn(undefined)
    try {
      const result = await searchIssues('repo:' + repo, ctrl.signal)
      if (ctrl.signal.aborted) return
      if (result.issues.length) open(result)
      else warn({ repo, message: result.incomplete ? '本次查询不完整，请稍后重试。' : '暂未查到开放的 Issue。' })
    } catch (e) {
      if (!ctrl.signal.aborted) warn({ repo, message: e instanceof Error ? e.message : '无法读取开放的 Issue。' })
    } finally {
      if (request.current === ctrl && !ctrl.signal.aborted) searching('')
    }
  }
  const total = metric === 'total'
  const offset = total ? (page - 1) * pageSize : 0
  const rows: (EventRow | Project)[] = !data ? [] : data.metric === 'total' ? data.items :
    data.items.filter(row => !multi || row.actors >= 5).slice(0, 30)
  const title = total ? 'Star 总数' : metric === 'issues' ? '新建 Issue' : '新增 Star'
  const frequency = days === 1 ? '每小时' : '每天'
  const timestamp = entry && (entry.board.metric === 'total' ? new Date(entry.saved).toISOString() : entry.board.endAt)
  const stale = !!error || (data && data.metric !== 'total' && data.stale)
  return (
    <main className="wrap trend-page">
      <div className="trend-heading">
        <h1><Github size={25} />GitHub 热榜</h1>
        <div className="trend-info" role="status">
          {data && <>
            {stale && <strong>上次快照</strong>}
            {data.metric === 'total' && data.partial && <strong>部分结果</strong>}
            <span data-tip={data.metric === 'total' ? '本次读取时间' : timeText(data.startAt) + ' – ' + timeText(data.endAt)}>
              {total ? '读取于 ' : '统计至 '}{timeText(timestamp)}
            </span>
            {busy && <span>正在更新…</span>}
          </>}
        </div>
      </div>
      <div className="trend-tools">
        <div className="trend-tabs" role="group" aria-label="热榜指标">
          {metrics.map(([id, label, Icon]) => <button key={id} aria-pressed={id === metric}
            onClick={() => select({ metric: id })}><Icon size={16} />{label}</button>)}
        </div>
        {total ? <div className="trend-filters">
          <Select label="热榜语言" variant="inline" value={language}
            options={[['', '全部语言'], ...languages.map<[string, string]>(s => [s, s])]}
            onChange={language => select({ language, page: 1 })} />
          <Select label="热榜 Star 范围" variant="inline" options={ranges} value={range}
            onChange={range => select({ range, page: 1 })} />
        </div> : <div className="trend-filters">
          <label><input type="checkbox" checked={multi} onChange={(event) => select({ multi: event.target.checked })} />至少 5 个账号参与</label>
          <div className="trend-period" role="group" aria-label="时间范围">
            {periods.map(([num, label]) => <button key={num} aria-pressed={num === days} onClick={() => select({ days: num })}>{label}</button>)}
          </div>
        </div>}
      </div>
      <section className={'trend-board ' + (total ? 'trend-projects' : 'trend-events')} aria-label={title + '排行'} aria-busy={busy}>
        {(error || !data) && <div role="status" className={data ? 'trend-notice' : 'trend-wait'}>
          {error || (total ? '正在读取 GitHub 公开仓库…' : '正在统计 GitHub 公开事件…')}
          {error && <button className="btn" onClick={retry}><RefreshCw />重试</button>}
        </div>}
        {data && (!rows.length ? (
          <p className="trend-wait">当前范围内暂无符合条件的仓库。</p>
        ) : (
          <table>
            <thead><tr>
              <th>排名</th><th>公开仓库</th>
              {total ? <><th>主要语言</th><th>Star 总数</th><th>Fork</th><th>最近推送</th></> :
                <><th>{title}</th><th>参与账号</th><th>{frequency}变化</th></>}
              <th>贡献机会</th>
            </tr></thead>
            <tbody>{rows.map((row, i) => {
              const [owner, repo] = row.repo.split('/')
              return <tr key={row.repo}>
                <td><span className="trend-index">{String(offset+i+1).padStart(2, '0')}</span></td>
                <th scope="row">
                  <a href={'https://github.com/' + row.repo} target="_blank" rel="noreferrer">
                    <span>{owner}/</span>{repo}<ExternalLink size={13} />
                  </a>
                  {'description' in row && row.description && <p className="trend-description" data-tip={row.description}>{row.description}</p>}
                  {lookupError?.repo === row.repo && <p role="alert" className="trend-error">{lookupError.message}</p>}
                </th>
                {'stars' in row ? <>
                  <td className="trend-language">{row.language || '—'}</td>
                  <td className="trend-total"><strong>{format(row.stars)}</strong></td>
                  <td className="trend-forks">{format(row.forks)}</td>
                  <td className="trend-date">{dateText(row.pushed)}</td>
                </> : <>
                  <td className="trend-total"><strong>{format(row.count)}</strong></td>
                  <td className="trend-actors">{format(row.actors)}</td>
                  <td><Bars label={frequency + title} row={row} /></td>
                </>}
                <td>
                  <button className="text-btn" aria-label={'查看 ' + row.repo + ' 的开放 Issue'}
                    disabled={target === row.repo} onClick={() => void find(row.repo)}>
                    {target === row.repo ? '读取中…' : '查看 Issue'}<ArrowRight size={15} />
                  </button>
                </td>
              </tr>
            })}</tbody>
          </table>
        ))}
      </section>
      <div className="trend-foot">
        <p className="trend-source">{total ? 'GitHub 公开仓库，按当前 Star 总数降序排列，不含已归档项目。' :
          <>ClickHouse GitHub 公开事件镜像 · 前 30 名 · {metric === 'issues'
            ? '按仓库与 Issue 编号去重，包含随后关闭的 Issue，不含 PR。'
            : '按加星事件去重，不扣除取消的 Star。'}榜单可能延迟或包含自动化账号。</>}
        </p>
        {data?.metric === 'total' && <div role="group" aria-label="热榜分页" className="trend-pages">
          <button disabled={page <= 1} onClick={() => select({ page: page-1 })}><ChevronLeft size={15} />上一页</button>
          <span>第 {page} 页</span>
          <button disabled={!data.more || page >= lastPage} onClick={() => select({ page: page+1 })}>下一页<ChevronRight size={15} /></button>
        </div>}
      </div>
    </main>
  )
}
