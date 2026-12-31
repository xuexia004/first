import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { ArrowRight, RefreshCw, Search } from 'lucide-react'
import { Select } from './SelectMenu'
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
  const scene = useRef<HTMLDivElement>(null)
  useEffect(() => () => task.current?.abort(), [])
  function move(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse' || !scene.current ||
        !window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const style = scene.current.style
    style.setProperty('--x', String(1 - 2 * (event.clientX - bounds.left) / bounds.width))
    style.setProperty('--y', String(1 - 2 * (event.clientY - bounds.top) / bounds.height))
  }
  function center() {
    scene.current?.style.removeProperty('--x')
    scene.current?.style.removeProperty('--y')
  }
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
  return <div className="discover-cover" onPointerMove={move} onPointerLeave={center} onPointerCancel={center}>
    <div className="cover-scene" aria-hidden="true" ref={scene}>
      <span className="peaks" />
      <span className="treeline" />
      <span className="pines" />
    </div>
    <h1>发现开源机会</h1>
    <form role="search" aria-label="全站 GitHub 检索" onSubmit={e => { e.preventDefault(); void search() }}>
      <Search size={20} />
      <input type="search" aria-label="主图搜索" value={query} disabled={busy} maxLength={repo ? 180 : 256}
        placeholder={repo ? '输入仓库名、技术栈或 org:组织名' : '搜索 GitHub Issue，输入关键词或 owner/repo'}
        onChange={e => { change(e.target.value); fail('') }} required />
      <Select label="搜索范围" options={[['issues', 'Issue'], ['repos', '仓库']]} value={type}
        disabled={busy} onChange={value => { select(value); fail('') }} />
      <button type="submit" aria-label={busy ? '正在检索' : '开始检索'} disabled={busy || !query.trim()}>
        {busy ? <RefreshCw className="spinning" size={19} /> : <ArrowRight size={21} />}
      </button>
    </form>
    {error && <p role="alert">{error}</p>}
  </div>
}
