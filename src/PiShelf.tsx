import { useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Check, ChevronDown, Compass, History, LoaderCircle, PanelLeftOpen, Plus, Search, X } from 'lucide-react'
import { chatKey, sessionRef, typedIssue, type Memory, type SessionItem, type Thread } from './piSessions'

type Props = {
  context: string
  items: SessionItem[]
  candidates: SessionItem[]
  waiting: Set<string>
  disabled: boolean
  select: (id: string) => void
  hide: (id: string, hidden: boolean) => void
}

const label = (id: string) => id === 'overview' ? '概览' : id.replace(/^demo:/, '')

export function PiShelf({ context, items, candidates, waiting, disabled, select, hide }: Props) {
  const [section, show] = useState<'会话' | '关联' | '已隐藏'>()
  const [search, query] = useState('')
  const back = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const drawer = useRef<HTMLDivElement>(null)
  const visible = items.filter(i => !i.hidden || waiting.has(i.id))
  useEffect(() => {
    if (!section) return
    input.current?.focus()
    // Hiding/restoring a session removes the focused button. Keep Esc and
    // Tab scoped to this drawer even when focus has fallen back to body.
    function keys(e: KeyboardEvent) {
      if (!drawer.current || e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      } else if (e.key === 'Tab') {
        const controls = drawer.current.querySelectorAll<HTMLElement>('button:enabled,input:enabled')
        const first = controls[0]
        const last = controls[controls.length - 1]
        if (!drawer.current.contains(document.activeElement) ||
            document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault()
          const target = e.shiftKey ? last : first
          target?.focus()
        }
      }
    }
    window.addEventListener('keydown', keys, true)
    return () => window.removeEventListener('keydown', keys, true)
  }, [section])
  function close() {
    show(undefined)
    query('')
    back.current?.focus()
  }
  function choose(id: string) {
    close()
    select(id)
  }
  const source = section === '关联' ? candidates : section === '已隐藏' ? items.filter(i => i.hidden) : visible
  const ref = section === '关联' && import.meta.env.MODE !== 'showcase' && typedIssue(search)
  const matches = source.filter(i => (i.id + ' ' + i.title).toLowerCase().includes(search.trim().toLowerCase()))
  function link(id: string, title: string, number?: number) {
    return <button key={id} disabled={disabled} className="pi-link" aria-label={'切换到' + label(id)}
      aria-current={id === context ? 'page' : undefined}
      data-tip={label(id) + (title ? ' · ' + title : '')} onClick={() => choose(id)}>
      {number ? <span>{'#' + number}</span> : <Compass size={17} />}
      {waiting.has(id) && <i aria-label="运行中" />}
    </button>
  }
  return <>
    <div className="pi-rail" role="navigation" aria-label="Issue 会话">
      <button ref={back} className="pi-manage" aria-expanded={!!section}
        aria-label="管理 Issue 会话" data-tip="管理 Issue 会话" onClick={() => section ? close() : show('会话')}>
        <PanelLeftOpen size={18} /> 会话
      </button>
      <div className="pi-links">
        {link('overview', '概览')}
        {visible.map(item => link(item.id, item.title, sessionRef(item.id)?.number))}
      </div>
      <button className="pi-add" data-tip="关联其他 Issue" aria-label="关联其他 Issue" onClick={() => show('关联')}>
        <Plus size={19} />
      </button>
    </div>
    {!!section && <div className="pi-curtain" onClick={e => { if (e.target === e.currentTarget) close() }}>
      <div ref={drawer} className="pi-directory" role="dialog" aria-modal="true" aria-label="会话管理">
        <header><strong>{section === '关联' ? '关联其他 Issue' : 'Issue 会话'}</strong>
          <button className="icon" aria-label="关闭会话管理" onClick={close}><X size={17} /></button>
        </header>
        <label><Search size={15} /><input ref={input} type="search" aria-label="搜索会话"
          placeholder={section === '关联' && import.meta.env.MODE !== 'showcase' ? '编号、仓库或 GitHub Issue 链接' : '搜索仓库、标题或编号'}
          value={search} onChange={e => query(e.target.value)} /></label>
        <div className="pi-directory-tabs">
          {(['会话', '关联', '已隐藏'] as const).map(t =>
            <button key={t} aria-pressed={t === section} onClick={() => show(t)}>
              {t === '关联' ? '添加 Issue' : t}
            </button>)}
        </div>
        <div className="pi-directory-list">
          {section === '会话' && !search && <button className="pi-general" disabled={disabled} onClick={() => choose('overview')}>
            <Compass size={16} />概览对话
          </button>}
          {matches.map(item => <div key={item.id} className="pi-session">
            <button className="pi-select" disabled={disabled} onClick={() => choose(item.id)}
              aria-current={item.id === context ? 'page' : undefined}>
              <b>{label(item.id)}</b>
              <span>{item.title || '历史会话'}</span>
              {waiting.has(item.id) ? <small><LoaderCircle className="pi-spin" size={12} /> 运行中</small>
                : !!item.stage && <small>{item.stage}</small>}
            </button>
            {section !== '关联' && <button className="icon" disabled={waiting.has(item.id)} onClick={() => hide(item.id, !item.hidden)}
              data-tip={item.hidden ? '恢复会话' : '从侧栏隐藏，保留对话和任务'}
              aria-label={(item.hidden ? '恢复' : '隐藏') + label(item.id)}>
              {item.hidden ? <ArchiveRestore size={16} /> : <Archive size={16} />}
            </button>}
          </div>)}
          {ref && !matches.some(m => m.id === ref) && <button className="pi-select" disabled={disabled} onClick={() => choose(ref)}>
            <b>{ref}</b><small>核实并进入工作区</small>
          </button>}
          {!ref && !matches.length && <p>{search ? '没有匹配的 Issue' : section === '关联' ? '可从发现列表选择其他 Issue。'
            : section === '会话' ? '点击「添加 Issue」开始关联。' : '没有隐藏的会话'}</p>}
        </div>
      </div>
    </div>}
  </>
}

type ThreadProps = {
  threads: Thread[]
  current: string
  activity: Record<string, { busy?: string }>
  disabled: boolean
  select: (id: string, index?: number) => void
  create?: () => void
  archive: () => Thread[]
}

export function PiThreads({ threads, current, activity, disabled, select, create, archive }: ThreadProps) {
  const [open, show] = useState(false)
  const [search, query] = useState('')
  const [device, setDevice] = useState<Thread[]>([])
  const [preview, view] = useState<Thread>()
  const host = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const issue = chatKey(current)?.issue
  const rows = [...threads]
  for (const [id, run] of Object.entries(activity)) {
    if (run.busy && chatKey(id)?.issue === issue && !rows.some(r => r.id === id))
      rows.unshift({ id, title: run.busy, turns: [] })
  }
  const active = rows.find(row => row.id === current)
  const name = (row: Thread) => (!row.turns.length && activity[row.id]?.busy) || row.title
  const term = search.trim().toLowerCase()
  function dismiss() {
    show(false)
    query('')
    view(undefined)
    setDevice([])
  }
  useEffect(() => {
    if (!open) return
    field.current?.focus()
    function outside(e: Event) {
      if (!host.current?.contains(e.target as Node)) dismiss()
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      dismiss()
      back.current?.focus()
    }
    window.addEventListener('keydown', escape, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    return () => {
      window.removeEventListener('keydown', escape, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
    }
  }, [open])
  function match(row: Thread, local: boolean) {
    const title = local ? row.title : name(row)
    const hit = term ? row.turns.findIndex(t => (t.q + '\n' + t.answer).toLowerCase().includes(term)) : -1
    if (term && hit < 0 && !title.toLowerCase().includes(term)) return null
    const running = !local && activity[row.id]?.busy
    const selected = !local && current === row.id
    const last = row.turns.at(-1)
    const summary = hit < 0 ? last?.answer : row.turns[hit].q
    return <button key={(local ? 'local:' : '') + row.id} className="pi-thread" aria-current={selected ? 'true' : undefined}
      onClick={() => {
        if (local) { view(row); return }
        dismiss()
        select(row.id, hit >= 0 ? hit : undefined)
      }}>
      <b>{title}</b>
      <small>{running ? '回复中' : (selected ? '当前 · ' : '') + row.turns.length + ' 轮'}</small>
      <span>{hit >= 0 ? '第 ' + (hit + 1) + ' 轮 · ' : ''}{running || summary || '尚无消息'}</span>
    </button>
  }
  const chats = open && rows.map(row => match(row, false)).filter(Boolean)
  const privateRows = open && device.map(row => match(row, true)).filter(Boolean)
  return <div className="pi-threads" ref={host}>
    <button className="pi-history-toggle" ref={back} aria-label="历史会话" aria-expanded={open} disabled={disabled}
      onClick={() => {
        if (open) dismiss()
        else { setDevice(archive()); show(true) }
      }}>
      <History size={15} />历史会话 <small>{rows.length}</small><ChevronDown size={13} />
    </button>
    {active && name(active) !== '新会话' && <span className="pi-current" data-tip={name(active)}>{name(active)}</span>}
    {create && <button className="pi-new" disabled={disabled} onClick={() => { dismiss(); create() }}>
      <Plus size={15} />新会话
    </button>}
    {open && <div className="pi-history" role="dialog" aria-label="当前 Issue 的会话">
      <label><Search size={15} />
        <input ref={field} type="search" aria-label="搜索历史消息" placeholder="搜索本 Issue 的问题和回答"
          value={search} onChange={e => { query(e.target.value); view(undefined) }} />
      </label>
      <div className="pi-directory-list" key={preview?.id}>
        {preview ? <>
          <button className="text-btn" onClick={() => { view(undefined); field.current?.focus() }}>返回会话列表</button>
          {preview.turns.map((t,i) => <div key={i} className="pi-local-turn"><b>{t.q}</b><p>{t.answer}</p></div>)}
        </> : <>
          {chats}
          {privateRows && privateRows.length > 0 && <><h3>仅在本机 · 只读</h3>{privateRows}</>}
          {chats && !chats.length && privateRows && !privateRows.length && <p>未找到相关消息</p>}
        </>}
      </div>
    </div>}
  </div>
}

export function MemoryEditor({ initial, provider, model, save, close }: {
  initial: Memory
  provider: string
  model?: string
  save: (value: Memory) => void
  close: () => void
}) {
  const [text, setText] = useState(initial.text)
  const [allow, toggle] = useState(initial.provider === provider)
  return <form className="pi-memory" onSubmit={e => {
    e.preventDefault()
    save({ text: text.trim(), provider: allow && model ? provider : undefined })
  }} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); close() } }}>
    <label>此 Issue 的记忆
      <textarea autoFocus rows={4} maxLength={1200} value={text} onChange={e => setText(e.target.value)}
        placeholder="记录已确认的结论、待办或本次修改的限制…" />
    </label>
    <small>仅保存在这台设备上</small>
    {model && <label className="pi-allow">
      <input type="checkbox" checked={allow} onChange={e => toggle(e.target.checked)} />
      此 Issue 提问时附给 {model}
    </label>}
    <div>
      <button type="button" className="text-btn" onClick={close}>取消</button>
      <button className="btn primary"><Check size={14} />{initial.text && !text.trim() ? '删除记忆' : '保存记忆'}</button>
    </div>
  </form>
}
