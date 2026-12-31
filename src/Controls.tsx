import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, Check, CircleAlert, Github, ScanLine, X } from 'lucide-react'
import { defaultFilters, type Filters, type Scan } from './model'
import type { Issue } from './types'
import { validRepository } from './search'
import { Select } from './SelectMenu'
import { StarFilter, rangeError } from './StarFilter'

export { Select }

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  // Close before React removes the node so the browser can restore focus to
  // the opener, including the control inside an underlying Pi dialog.
  useLayoutEffect(() => {
    const modal = ref.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  return (
    <dialog
      aria-labelledby="dialog-title"
      ref={ref}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section>
        <header>
          <h2 id="dialog-title">{title}</h2>
          <button className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </section>
    </dialog>
  )
}

function Scanning() {
  return (
    <svg
      viewBox="0 0 20 20"
      width="20"
      height="20"
      stroke="currentColor"
      fill="none"
      aria-hidden="true"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeDasharray="0.1 3"
    >
      <circle cx="10" cy="10" r="8.5" />
      <path opacity=".65" d="M4 6h12M2 10h16M4 14h12" />
      <ellipse className="scan-line" cx="10" cy="10" rx="5" ry="8.5" strokeDasharray="0.1 2.4" />
    </svg>
  )
}

export function ScanDialog({
  close,
  onResult,
  current,
  demo,
  initial,
  find,
}: {
  close: () => void
  onResult: (s: Scan | null) => void
  current: Scan | null
  demo: boolean
  initial?: string
  find: () => void
}) {
  const [repo, setRepo] = useState(initial || current?.repo || '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [fullScan, setFullScan] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function scan() {
    if (busy) return
    const fullName = repo
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\/$/, '')
      .replace(/\.git$/, '')
    if (!validRepository(fullName)) {
      setError('请输入 owner/repo 或完整的 GitHub 仓库地址。')
      return
    }
    setBusy(true)
    setError('')
    const controller = new AbortController()
    request.current = controller
    try {
      const res = await fetch('/api/scan?repo=' + encodeURIComponent(fullName) + (fullScan ? '' : '&quick=1'), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
      })
      if (res.status === 401) {
        setError('站点访问已过期，请刷新页面并重新登录后重试。')
        return
      }
      const data = await res.json()
      if (!res.ok || !Array.isArray(data.issues)) {
        setError(data.error || '无法获取扫描结果，请稍后再试。')
        return
      }
      onResult({ repo: data.issues[0]?.repo || fullName, ...data })
    } catch (err) {
      if (!controller.signal.aborted)
        setError(
          err instanceof Error && err.name === 'TimeoutError'
            ? '扫描超时，请稍后重试。'
            : '无法连接扫描服务，请确认服务已启动。',
        )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="扫描公开仓库" close={close}>
      <p>输入仓库地址，或 <button type="button" className="text-btn" disabled={busy} onClick={find}>按关键词和语言搜索仓库</button></p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void scan()
        }}
      >
        <label className="field">
          GitHub 仓库
          <span className="input">
            <Github size={19} />
            <input
              autoFocus
              disabled={busy}
              maxLength={180}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              aria-invalid={!!error}
              aria-describedby={error ? 'scan-error' : undefined}
              value={repo}
              onChange={(e) => {
                setRepo(e.target.value)
                setError('')
              }}
              placeholder="owner/repository 或 GitHub 仓库网址"
            />
          </span>
        </label>
        <div className="chips">
          {['modelcontextprotocol/python-sdk', 'sierra-research/tau-bench'].map((s) => (
            <button
              key={s}
              type="button"
              disabled={busy}
              onClick={() => {
                setRepo(s)
                setError('')
              }}
            >
              {s}
            </button>
          ))}
        </div>
        {error && (
          <p id="scan-error" role="alert" className="error">
            <CircleAlert size={17} />
            {error}
          </p>
        )}
        <label className="check scan-depth">
          <input type="checkbox" checked={fullScan} disabled={busy} onChange={e => setFullScan(e.target.checked)} />
          扫描时逐条核查讨论和关联 PR
        </label>
        <p className="scan-caption">{fullScan ? '完整扫描会花更长时间。' : '先列出 Issue，进入工作区时再核实。'}</p>
        {busy && <p role="status">正在读取 GitHub 的公开记录，请稍候…</p>}
        <footer>
          {!demo && (
            <button type="button" className="text-btn" onClick={() => onResult(null)}>
              返回演示数据
            </button>
          )}
          {demo && current && (
            <button type="button" className="text-btn" onClick={() => onResult(current)}>
              查看上次结果
            </button>
          )}
          <button className="btn primary" disabled={busy}>
            {busy ? <Scanning /> : <ScanLine />}
            {busy ? '扫描中' : '开始扫描'}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}

const technologies = ['Python', 'TypeScript', 'JavaScript', 'Rust', 'Go', 'Java', 'C++', 'C#', 'Ruby', 'Swift', 'Kotlin', 'PHP']
const directions = ['文档', '测试', '修复', '重构', '功能', '设计', '无障碍']

export function SkillPicker({ chosen, set }: { chosen: string[]; set: (skills: string[]) => void }) {
  const [typed, setTyped] = useState('')
  const custom = chosen.filter((s) => !technologies.includes(s) && !directions.includes(s))
  const full = chosen.length >= 50
  function toggle(name: string) {
    if (chosen.includes(name)) set(chosen.filter((s) => s !== name))
    else if (!full) set([...chosen, name])
  }
  function group(title: string, options: string[]) {
    return (
      <div className="skill-block" role="group" aria-label={title}>
        <h3>{title}</h3>
        <div className="chips skills">
          {options.map((name) => (
            <button type="button" key={name} aria-pressed={chosen.includes(name)}
              disabled={full && !chosen.includes(name)} onClick={() => toggle(name)}>
              {chosen.includes(name) && <Check size={14} />}
              {name}
            </button>
          ))}
        </div>
      </div>
    )
  }
  return (
    <>
      {group('技术栈', [...technologies, ...custom])}
      <form className="with-action" onSubmit={(e) => {
        e.preventDefault()
        const name = typed.trim()
        if (!name || full) return
        const value = [...technologies, ...directions, ...custom].find((s) => s.toLowerCase() === name.toLowerCase()) ?? name
        if (!chosen.includes(value)) set([...chosen, value])
        setTyped('')
      }}>
        <span className="input">
          <input aria-label="其他技术栈" placeholder={full ? '已选满 50 项' : '添加框架、语言或标签'}
            maxLength={35} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </span>
        <button className="btn" disabled={!typed.trim() || full}>添加</button>
      </form>
      {group('贡献方向', directions)}
    </>
  )
}

export function FilterDialog({
  value,
  issues,
  save,
  close,
}: {
  value: Filters
  issues: Issue[]
  save: (filters: Filters) => void
  close: () => void
}) {
  const [draft, set] = useState(value)
  return (
    <Dialog title="筛选 Issue" close={close}>
      {(['language', 'label'] as const).map((field) => {
        const label = field === 'language' ? '仓库主语言' : 'Issue 标签'
        const options = [
          ...new Set(issues.flatMap((i) => (field === 'language' ? [i.language] : i.labels))),
        ]
          .filter(Boolean)
          .sort()
        return (
          <label className="field" key={field}>
            {label}
            <Select
              variant="field"
              label={label}
              value={draft[field]}
              onChange={v => set({ ...draft, [field]: v })}
              options={[['', '不限'], ...options.map((v): [string, string] => [v, v])]}
            />
          </label>
        )
      })}
      <StarFilter range={draft} change={(range) => set({ ...draft, ...range })} />
      <label className="check">
        <input
          type="checkbox"
          checked={draft.unassigned}
          onChange={(e) => set({ ...draft, unassigned: e.target.checked })}
        />
        仅看未指派的 Issue
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={draft.withoutPR}
          onChange={(e) => set({ ...draft, withoutPR: e.target.checked })}
        />
        仅看未发现关联 PR 的 Issue
      </label>
      <footer>
        <button className="text-btn" onClick={() => save(defaultFilters)}>
          重置筛选
        </button>
        <button className="btn primary" disabled={!!rangeError(draft)} onClick={() => save(draft)}>
          应用筛选 <ArrowRight />
        </button>
      </footer>
    </Dialog>
  )
}
