import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, GitFork, Search, Star } from 'lucide-react'
import { Dialog, Select } from './Controls'
import { languages, searchIssues, type SearchResult } from './search'
import { dateText } from './discovery'
import { api } from './workflow'
import { useLocal } from './model'

type Repo = {
  repo: string; description: string; language: string; stars: number; forks: number; topics: string[]; pushed: string
}
type Result = { items: Repo[]; total: number; more: boolean; partial: boolean }
const initial = { q: '', language: '', topic: '', stars: '0', sort: 'best' }

export function RepoSearch({ close, scan, onResult, initialQuery = '' }: {
  initialQuery?: string
  close: () => void; scan: (name: string) => void; onResult: (result: SearchResult) => void
}) {
  const [last, remember] = useLocal('repo-query', initial)
  const [params, set] = useState(initialQuery ? { ...initial, q: initialQuery } : last)
  const [result, display] = useState<Result>()
  const [page, setPage] = useState(1)
  const [error, fail] = useState('')
  const [busy, pending] = useState('')
  const ctrl = useRef<AbortController | null>(null)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (initialQuery) void load(1)
    return () => ctrl.current?.abort()
  }, [])
  function update(change: Partial<typeof params>) {
    set(prev => ({ ...prev, ...change }))
    display(undefined)
    fail('')
  }
  async function load(next: number, name?: string) {
    if (busy) return
    const c = new AbortController()
    ctrl.current = c
    fail('')
    pending(name || 'search')
    try {
      if (name) {
        const response = await searchIssues('repo:' + name, c.signal)
        if (!c.signal.aborted) onResult(response)
      } else {
        const args = new URLSearchParams({ ...params, page: String(next) })
        const found = await api<Result>('repositories?' + args, undefined, c.signal)
        if (c.signal.aborted) return
        remember(params)
        display(found)
        setPage(next)
        list.current?.scrollTo(0, 0)
      }
    } catch (e) {
      if (!c.signal.aborted) fail(e instanceof Error ? e.message : '检索失败，请重试。')
    } finally {
      if (!c.signal.aborted) pending('')
    }
  }
  return <Dialog title="搜索 GitHub 仓库" close={close}>
    <div className="repo-browser">
      <form onSubmit={e => { e.preventDefault(); void load(1) }}>
        <div className="repo-query">
          <span className="input"><Search size={18} />
            <input autoFocus aria-label="仓库关键词" value={params.q} maxLength={180} disabled={!!busy}
              onChange={e => update({ q: e.target.value })} placeholder="关键词、仓库名或 org:组织名" />
          </span>
          <button className="btn primary" disabled={!!busy}>{busy === 'search' ? '检索中…' : '搜索仓库'}</button>
        </div>
        <div className="repo-filters">
          <Select label="仓库语言" variant="field" value={params.language} disabled={!!busy}
            options={[['', '全部语言'], ...languages.map<[string, string]>(s => [s, s])]}
            onChange={language => update({ language })} />
          <span className="input"><input value={params.topic} placeholder="主题，如 llm" maxLength={50}
            aria-label="仓库主题" disabled={!!busy} onChange={e => update({ topic: e.target.value })} /></span>
          <Select label="最少星标" variant="field" value={params.stars} disabled={!!busy}
            options={['0', '10', '100', '500', '1000', '10000'].map(s => [s, s === '0' ? '不限星标' : '★ ≥ ' + s])}
            onChange={stars => update({ stars })} />
          <Select label="仓库排序" variant="field" value={params.sort} disabled={!!busy}
            options={[['best', '最佳匹配'], ['stars', '星标最多'], ['updated', '最近更新'], ['forks', '分支最多']]}
            onChange={sort => update({ sort })} />
        </div>
      </form>
      {error && <p role="alert" className="error">{error}</p>}
      {!result && !busy && <div className="chips">
        {['llm', 'machine-learning', 'developer-tools', 'web', 'cli'].map(topic =>
          <button key={topic} onClick={() => update({ topic })}>#{topic}</button>)}
        <button onClick={() => update(initial)}>重置</button>
      </div>}
      {result && <>
        <div className="repo-summary">
          <span role="status">{result.partial ? '部分结果' : result.total.toLocaleString() + ' 个公开仓库'}</span>
          <button disabled={!!busy || page < 2} onClick={() => load(page - 1)}>上一页</button>
          <b>{page}</b>
          <button disabled={!!busy || !result.more || page >= 83} onClick={() => load(page + 1)}>下一页</button>
        </div>
        <div className="repo-hits" ref={list}>
          {result.items.map(r => <article key={r.repo}>
            <div>
              <a href={'https://github.com/' + r.repo} target="_blank" rel="noreferrer">{r.repo}<ArrowUpRight size={15} /></a>
              <p>{r.description}</p>
              <small>{r.language} <Star size={13} />{r.stars.toLocaleString()} <GitFork size={13} />{r.forks.toLocaleString()}
                <span>{dateText(r.pushed)} 推送</span></small>
            </div>
            <div>
              <button className="btn" disabled={!!busy} onClick={() => load(1, r.repo)}>{busy === r.repo ? '载入中…' : '查看 Issue'}</button>
              <button className="text-btn" disabled={!!busy} onClick={() => scan(r.repo)}>扫描仓库</button>
            </div>
          </article>)}
          {!result.items.length && <p>没有匹配的仓库，请放宽条件。</p>}
        </div>
      </>}
    </div>
  </Dialog>
}
