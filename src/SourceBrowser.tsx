import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, FileCode2, Folder, GitBranch, Search } from 'lucide-react'
import type { Context } from './workflow'
import './source-browser.css'

type Entry =
  | { name: string; kind: 'dir' | 'symlink' | 'submodule' }
  | { name: string; kind: 'file'; size: number }

export type Revision = Pick<Context, 'branch' | 'ref'>
export type Directory = Revision & { path: string; entries: Entry[]; truncated: boolean }

function sizeLabel(size: number) {
  return size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KiB'
}

function blocked(entry: Entry) {
  if (entry.kind === 'symlink') return '符号链接'
  if (entry.kind === 'submodule') return '子模块'
  if (entry.kind === 'file' && entry.size > 100 * 1024) return '超过 100 KiB'
  return ''
}

export function DirectoryList({
  directory,
  repo,
  selected,
  busy,
  visit,
  read,
}: {
  directory: Directory
  repo: string
  selected?: string
  busy: boolean
  visit: (path: string) => void
  read: (path: string) => void
}) {
  const { path, entries, truncated, ref } = directory
  const [term, filter] = useState('')
  const [limit, show] = useState(40)
  const crumbs = path ? path.split('/') : []
  const visible = entries.filter((item) => item.name.toLowerCase().includes(term.trim().toLowerCase()))
  const upstream = 'https://github.com/' + repo + '/tree/' + ref + '/' + crumbs.map(encodeURIComponent).join('/')
  return (
    <div className="tree-browser">
      <p className="ref">
        <GitBranch size={15} />
        {ref.slice(0, 9)} · {entries.length} 项{truncated && '（部分）'}
        <a href={upstream} target="_blank" rel="noreferrer">
          GitHub <ArrowUpRight size={14} />
        </a>
      </p>
      <div className="tree-crumbs" role="group" aria-label="目录位置">
        <button disabled={busy || !path} onClick={() => visit('')}>根目录</button>
        {crumbs.map((name, i) => (
          <span key={i}>
            <ChevronRight size={14} />
            <button disabled={busy || i === crumbs.length - 1} onClick={() => visit(crumbs.slice(0, i + 1).join('/'))}>
              {name}
            </button>
          </span>
        ))}
      </div>
      <div className="input">
        <Search size={17} />
        <input
          type="search"
          aria-label="筛选当前目录"
          placeholder="筛选当前目录"
          value={term}
          onChange={(e) => {
            filter(e.target.value)
            show(40)
          }}
        />
      </div>
      <div className="paths" aria-label="目录内容" role="group">
        {visible.slice(0, limit).map((item) => {
          const next = path ? path + '/' + item.name : item.name
          const folder = item.kind === 'dir'
          const unsupported = blocked(item)
          return (
            <button
              key={item.name}
              disabled={busy || !!unsupported}
              aria-label={(folder ? '打开目录 ' : '文件 ') + item.name + (unsupported ? ' · ' + unsupported : '')}
              className={selected === next ? 'chosen-file' : undefined}
              onClick={() => folder ? visit(next) : read(next)}
            >
              {folder ? <Folder size={16} /> : <FileCode2 size={16} />}
              <bdi>{item.name}</bdi>
              {folder ? <ChevronRight size={14} /> : (
                <small>{unsupported || (item.kind === 'file' && sizeLabel(item.size))}</small>
              )}
            </button>
          )
        })}
        {visible.length > limit && (
          <button className="text-btn" onClick={() => show(limit + 50)}>继续加载</button>
        )}
        {!visible.length && <p>{term.trim() ? '当前目录没有匹配项。' : '当前目录没有可显示的条目。'}</p>}
      </div>
      {truncated && <small>目录未完整列出，请前往 GitHub 查看其余条目。</small>}
    </div>
  )
}

// A small file can contain tens of thousands of blank lines. Bound the number
// of DOM nodes while preserving actual line numbers and links into the commit.
const PAGE = 400
export function CodeLines({
  content,
  range,
  select,
}: {
  content: string
  range?: number
  select: (line?: number) => void
}) {
  const lines = useMemo(() => content.split('\n'), [content])
  const [offset, setOffset] = useState(() => Math.floor(((range ?? 1) - 1) / PAGE) * PAGE)
  const [term, setTerm] = useState('')
  const lower = useMemo(() => lines.map((line) => line.toLowerCase()), [lines])
  const matches = useMemo(() => {
    const query = term.trim().toLowerCase()
    const found: number[] = []
    if (query) lower.forEach((line, index) => {
      if (line.includes(query)) found.push(index + 1)
    })
    return found
  }, [term, lower])
  const current = range ? matches.indexOf(range) : -1
  useEffect(() => {
    if (term.trim()) select(matches[0])
  }, [term, matches, select])
  function jump(direction: number) {
    if (!matches.length) return
    const index = current === -1 && direction === -1 ? 0 : current
    select(matches[(index + direction + matches.length) % matches.length])
  }
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (range) setOffset(Math.floor((range - 1) / PAGE) * PAGE)
  }, [range])
  useEffect(() => {
    const root = box.current
    if (!root) return
    const line = range ? root.children[range - offset - 1] : null
    if (!line) root.scrollTop = 0
    else {
      const y = line.getBoundingClientRect().top - root.getBoundingClientRect().top
      if (y < 0 || y + line.clientHeight > root.clientHeight) root.scrollTop += y - 48
    }
  }, [range, offset])
  function turn(delta: number) {
    select(undefined)
    setOffset(offset + delta)
  }
  return (
    <>
      {lines.length > 20 && (
        <div className="input tree-find">
          <Search size={16} />
          <input
            type="search"
            placeholder="在文件中查找"
            aria-label="在文件中查找"
            maxLength={160}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) jump(e.shiftKey ? -1 : 1)
            }}
          />
          <small role="status">{term.trim() ? (current + 1) + '/' + matches.length + ' 行' : lines.length + ' 行'}</small>
          <button aria-label="上一个匹配行" disabled={!matches.length} onClick={() => jump(-1)}>
            <ChevronUp size={16} />
          </button>
          <button aria-label="下一个匹配行" disabled={!matches.length} onClick={() => jump(1)}>
            <ChevronDown size={16} />
          </button>
        </div>
      )}
      <div className="source-lines" ref={box}>
        {lines.slice(offset, offset + PAGE).map((line, i) => {
          const n = offset + i + 1
          return (
            <div key={n} className={range === n ? 'highlight-line' : ''}>
              <button data-tip="选中行" aria-label={'选中第 ' + n + ' 行'} onClick={() => select(n)}>{n}</button>
              <code>{line}</code>
            </div>
          )
        })}
      </div>
      {lines.length > PAGE && (
        <div className="tree-pages">
          <button className="text-btn" disabled={!offset} onClick={() => turn(-PAGE)}>上一页</button>
          <small aria-live="polite">{offset + 1}–{Math.min(offset + PAGE, lines.length)} / {lines.length} 行</small>
          <button className="text-btn" disabled={offset + PAGE >= lines.length} onClick={() => turn(PAGE)}>下一页</button>
        </div>
      )}
    </>
  )
}
