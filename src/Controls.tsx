import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, Check, ChevronDown, CircleAlert, Github, ScanLine, X } from 'lucide-react'
import { defaultFilters, defaultSkills, type Filters, type Scan } from './model'
import type { Issue } from './types'

export function Select({
  value,
  options,
  label,
  onChange,
  icon,
}: {
  value: string
  options: [string, string][]
  label: string
  onChange: (s: string) => void
  icon?: ReactNode
}) {
  return (
    <label className="select">
      {icon}
      <span>{options.find(([id]) => id === value)?.[1]}</span>
      <ChevronDown size={15} />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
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
}: {
  close: () => void
  onResult: (s: Scan | null) => void
  current: Scan | null
  demo: boolean
}) {
  const [repo, setRepo] = useState(current?.repo || '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function scan() {
    if (busy) return
    const fullName = repo
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\/$/, '')
      .replace(/\.git$/, '')
    if (!/^[\w-]+\/[\w.-]+$/.test(fullName)) {
      setError('请输入 owner/repo 或完整的 GitHub 仓库地址。')
      return
    }
    setBusy(true)
    setError('')
    const controller = new AbortController()
    request.current = controller
    try {
      const res = await fetch('/api/scan?repo=' + encodeURIComponent(fullName), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
      })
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
      <p>按最近更新顺序查找最多 15 条开放的 Issue，检查负责人、关联 PR 和近期讨论。</p>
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
          <p role="alert" className="error">
            <CircleAlert size={17} />
            {error}
          </p>
        )}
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

export function Preferences({
  skills,
  close,
  save,
}: {
  skills: string[]
  close: () => void
  save: (s: string[]) => void
}) {
  const [chosen, set] = useState(skills)
  const [typed, setTyped] = useState('')
  const options = Array.from(
    new Set([
      'Python',
      'TypeScript',
      'JavaScript',
      'Rust',
      'Go',
      'Java',
      'C++',
      '文档',
      '测试',
      '修复',
      '重构',
      '功能',
      '设计',
      '无障碍',
      ...chosen,
    ]),
  )
  return (
    <Dialog title="推荐偏好" close={close}>
      <p>选择你的技术栈和感兴趣的贡献方向。推荐分会随之更新，负责人和 PR 检查不受影响。</p>
      <div className="chips skills">
        {options.map((s) => (
          <button
            key={s}
            aria-pressed={chosen.includes(s)}
            disabled={chosen.length >= 50 && !chosen.includes(s)}
            onClick={() => set(chosen.includes(s) ? chosen.filter((v) => v !== s) : [...chosen, s])}
          >
            {chosen.includes(s) && <Check size={15} />}
            {s}
          </button>
        ))}
      </div>
      <form
        className="with-action"
        onSubmit={(e) => {
          e.preventDefault()
          const t = typed.trim()
          if (chosen.length < 50 && t && !chosen.some((x) => x.toLowerCase() === t.toLowerCase())) set([...chosen, t])
          setTyped('')
        }}
      >
        <span className="input">
          <input
            aria-label="其他技术栈"
            placeholder="其他语言或标签"
            value={typed}
            maxLength={35}
            onChange={(e) => setTyped(e.target.value)}
          />
        </span>
        <button className="btn" disabled={!typed.trim() || chosen.length >= 50}>
          添加
        </button>
      </form>
      <footer>
        <button className="text-btn" onClick={() => set(defaultSkills)}>
          恢复默认
        </button>
        <button className="btn primary" onClick={() => save(chosen)}>
          保存偏好
        </button>
      </footer>
    </Dialog>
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
        const options = [
          ...new Set(issues.flatMap((i) => (field === 'language' ? [i.language] : i.labels))),
        ]
          .filter(Boolean)
          .sort()
        return (
          <label className="field" key={field}>
            {field === 'language' ? '仓库主语言' : 'Issue 标签'}
            <select value={draft[field]} onChange={(e) => set({ ...draft, [field]: e.target.value })}>
              <option value="">不限</option>
              {options.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        )
      })}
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
        <button className="btn primary" onClick={() => save(draft)}>
          应用筛选 <ArrowRight />
        </button>
      </footer>
    </Dialog>
  )
}
