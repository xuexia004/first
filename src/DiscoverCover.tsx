import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, RefreshCw, Search } from 'lucide-react'
import { searchIssues, validRepository, type SearchResult } from './search'

export function DiscoverCover({ onIssues, onRepos }: {
  onIssues: (result: SearchResult) => void
  onRepos: (q: string) => void
}) {
  const [type, select] = useState('issues')
  const [query, change] = useState('')
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const task = useRef<AbortController | null>(null)
  useEffect(() => () => task.current?.abort(), [])
  const repo = type === 'repos'
  async function search() {
    const q = query.trim()
    if (!q || busy) return
    if (repo) return onRepos(q)
    const ctrl = new AbortController()
    task.current = ctrl
    fail('')
    wait(true)
    try {
      const result = await searchIssues(validRepository(q) ? 'repo:' + q : q, ctrl.signal)
      if (!ctrl.signal.aborted) onIssues(result)
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : '搜索失败，请重试。')
    } finally {
      if (!ctrl.signal.aborted) wait(false)
    }
  }
  return <div className="discover-cover">
    <h1>发现开源机会</h1>
    <form role="search" aria-label="全站 GitHub 检索" onSubmit={e => { e.preventDefault(); void search() }}>
      <Search size={20} />
      <input type="search" aria-label="主图搜索" value={query} disabled={busy} maxLength={repo ? 180 : 256}
        placeholder={repo ? '输入仓库名、技术栈或 org:组织名' : '搜索 GitHub Issue，输入关键词或 owner/repo'}
        onChange={e => { change(e.target.value); fail('') }} required />
      <label>
        <select aria-label="搜索范围" value={type} disabled={busy} onChange={e => { select(e.target.value); fail('') }}>
          <option value="issues">Issue</option>
          <option value="repos">仓库</option>
        </select>
        <ChevronDown size={15} />
      </label>
      <button type="submit" aria-label={busy ? '正在检索' : '开始检索'} disabled={busy || !query.trim()}>
        {busy ? <RefreshCw className="spinning" size={19} /> : <ArrowRight size={21} />}
      </button>
    </form>
    {error && <p role="alert">{error}</p>}
  </div>
}
