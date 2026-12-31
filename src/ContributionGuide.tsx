import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, BookOpenCheck, ChevronDown, RefreshCw } from 'lucide-react'
import { api } from './workflow'
import { guidance, type Guidelines } from './contributionRules'
import { ChecklistPanel, type Analysis } from './ChecklistPanel'
import './contributing.css'

const cache = new Map<string, { data: Guidelines; until: number }>()
const requests = new Map<string, Promise<Guidelines>>()
const keyFor = (repo: string, sha?: string) => repo.toLowerCase() + '@' + (sha || 'HEAD')
function read(key: string) {
  const hit = cache.get(key)
  return hit && hit.until > Date.now() ? hit.data : undefined
}

export async function loadGuidelines(repo: string, sha?: string, force = false) {
  const key = keyFor(repo, sha)
  const hit = !force && read(key)
  if (hit) return hit
  const existing = requests.get(key)
  if (existing) return existing
  const query = new URLSearchParams({ repo, ...(sha && { ref: sha }), ...(force && { refresh: '1' }) })
  const request = api<Guidelines>('contributing?' + query, undefined, AbortSignal.timeout(40000))
    .then(data => {
      if (data.repo?.toLowerCase() !== repo.toLowerCase() || (sha && data.ref !== sha) ||
          !/^[a-f0-9]{40}$/.test(data.ref) || !Array.isArray(data.files) ||
          data.files.some(file => typeof file.content !== 'string' || typeof file.path !== 'string' ||
            !file.url?.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/blob/${data.ref}/`)))
        throw Error('指南与当前仓库或提交不符，请重试。')
      const entry = { data, until: Date.now() + (['unavailable', 'partial'].includes(data.status) ? 30000 : 300000) }
      cache.set(key, entry)
      cache.set(keyFor(repo, data.ref), entry)
      while (cache.size > 40) cache.delete(cache.keys().next().value!)
      return data
    }).finally(() => requests.delete(key))
  requests.set(key, request)
  return request
}

const states = {
  missing: '常用位置未发现指南，请核对仓库说明',
  partial: '仅获取部分文件，请核对原文',
  unavailable: '暂时无法读取，请重试或前往仓库',
  ready: '请核对贡献指南和 PR 模板',
}

export function ContributionGuide({ repo, number, sha, preview = false, review = false, report, packed }: {
  repo: string; number: number; sha?: string; preview?: boolean; review?: boolean
  report?: (result?: Analysis) => void; packed?: boolean
}) {
  const key = keyFor(repo, sha)
  const [analysis, setAnalysis] = useState<Analysis>()
  useEffect(() => { report?.(analysis) }, [analysis, report])
  const [expanded, toggle] = useState(false)
  const [retry, retryLoad] = useState(0)
  const attempted = useRef(0)
  const [result, set] = useState<{ key: string; data?: Guidelines; error?: string }>()
  const current = result?.key === key ? result : undefined
  const data = current?.data ?? read(key)
  const hits = useMemo(() => data ? guidance(data.files) : [], [data])
  const active = expanded || !preview
  useEffect(() => {
    if (!active) return
    let ignore = false
    set(undefined)
    const force = attempted.current !== retry
    attempted.current = retry
    loadGuidelines(repo, sha, force)
      .then(value => { if (!ignore) set({ key, data: value }) })
      .catch(err => { if (!ignore) set({ key, error: err instanceof Error && err.name === 'TimeoutError'
        ? '指南读取超时，请重新读取。' : err instanceof Error && err.message.includes('超限')
          ? err.message : states.unavailable }) })
    return () => { ignore = true }
  }, [active, repo, sha, key, retry])
  const important = hits.filter(h => h.important)
  const status = current?.error || (data?.stale ? '正在使用上次读取的指南' : data && data.status !== 'ready' && states[data.status])
  const reason = current?.error || (data?.retryAfter ? `GitHub 额度不足，预计 ${data.retryAfter} 秒后可重试。` : data?.reason)
  const summary = (important.length ? important.map(h => h.label).join(' · ') + (status ? ' · ' + status : '') : status) || (data ?
    (hits.length ? hits.map(h => h.label).slice(0, 2).join(' · ') : states.ready) : active ? '正在读取仓库指南…' : '')
  return <section className={'contributing' + (important.length ? ' policy-alert' : '')} aria-label="仓库贡献要求">
    <button className="policy-switch" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
      <BookOpenCheck size={17} />
      <strong>{review ? '提交前核对贡献要求' : '贡献要求'}</strong>
      {analysis?.running ? <small>AI 分析中</small> : analysis?.list &&
        <small>中文清单 {analysis.count}/{analysis.list.items.length}</small>}
      {(!preview || expanded || important.length > 0) && <span>{summary}</span>}
      <ChevronDown size={16} />
    </button>
    {(expanded || !preview || !!data) && <div className="policy-body" hidden={!expanded}>
      {data?.stale && <p role="status">显示缓存版本 {data.ref.slice(0, 8)}{data.fetchedAt && ' · ' + new Date(data.fetchedAt * 1000).toLocaleString('zh-CN')}。默认分支可能已更新。</p>}
      {status && (important.length > 0 || reason && reason !== status) && <p role="status">{reason || status}</p>}
      {!!data?.files.length && <ChecklistPanel data={data} number={number} active={expanded}
        key={data.repo + '#' + number + '@' + data.ref} onChange={setAnalysis} packed={packed} />}
      {!!hits.length && <p>以下是按关键词定位的原文片段，请按本次改动核对适用条件。</p>}
      {hits.map(hit => {
        const file = data!.files.find(f => f.path === hit.path)!
        return <details key={hit.label} open={hit.important && !analysis?.list || undefined}>
          <summary>{hit.label}</summary>
          <blockquote>{hit.quote.split(/\n\n+/).map(paragraph => paragraph.replace(/\n/g, ' ')).join('\n\n')}</blockquote>
          <a href={file.url + '#L' + hit.line + (hit.end > hit.line ? '-L' + hit.end : '')} target="_blank" rel="noreferrer">
            {hit.path} · 第 {hit.line} 行 <ArrowUpRight size={14} />
          </a>
        </details>
      })}
      <div className="guide-files">
        {data?.files.map(file => <a key={file.path} href={file.url} target="_blank" rel="noreferrer">
          {file.kind === 'template' ? 'PR 模板' : '贡献指南'} · {file.path} <ArrowUpRight size={14} />
        </a>)}
        <a href={'https://github.com/' + repo + (data?.ref ? '/tree/' + data.ref : '')} target="_blank" rel="noreferrer">
          {repo}{data && ' @ ' + data.ref.slice(0, 8)} <ArrowUpRight size={14} />
        </a>
        {(data || current?.error) && <button className="text-btn" disabled={analysis?.running} onClick={() => retryLoad(n => n + 1)}>
          <RefreshCw size={13} />重新读取
        </button>}
      </div>
    </div>}
  </section>
}
