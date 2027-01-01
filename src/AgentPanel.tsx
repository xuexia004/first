import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  CircleAlert,
  ClipboardList,
  Code2,
  Compass,
  FilePenLine,
  FlaskConical,
  GitPullRequest,
  LoaderCircle,
  Eraser,
  Network,
  Search,
  Settings2,
  Sparkles,
  Square,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { Issue } from './types'
import { Select } from './SelectMenu'
import { issueId, localKey, repoName, score, useLocal, type Note } from './model'
import { stages } from './workflow'
import { scoreParts } from './recommend'
import type { SearchResult } from './search'
import { apiPlanner, contributionTools, guidedPlan, requestEvidence, type Focus, type Findings } from './tasks'
import { useModelProviders } from './modelProviders'
import { runPi, type Trace } from './pi'

import { IssueAI } from './IssueAI'
import { MemoryEditor, PiShelf, PiThreads } from './PiShelf'
import { chatKey, modelHistory, sessionRef, sharedMemory } from './piSessions'
import { usePiSessions, type ChatProps } from './usePiSessions'
import { demoIssues } from './demo'

type Props = ChatProps & {
  focus: Focus
  close: () => void
  open: (i: Issue, change?: Partial<Note>, via?: Note['via']) => Promise<boolean>
  showResults: (r: SearchResult) => void
  onSearch: () => void
  preferences: () => void
}
type Suggestion = [string, LucideIcon]
const showcase = import.meta.env.MODE === 'showcase'
const discovery: Suggestion[] = [
  ...(!showcase ? [['按偏好搜索 GitHub', Search] as Suggestion] : []),
  ['推荐当前列表前 3 条', Compass],
  ['分析当前 Issue', ClipboardList],
]
function suggestions({ workspace, issue, note }: Focus): Suggestion[] {
  if (!workspace)
    return issue
      ? [...discovery, ...(issue.demo ? [['演练修复与验证', FlaskConical] as Suggestion] : [])]
      : discovery.slice(0, 2)
  const tools: Suggestion[] = [
    ['分析当前 Issue', ClipboardList],
    ['起草英文留言', FilePenLine],
    ['调查相关源码', Code2],
    issue?.demo ? ['演练修复与验证', FlaskConical] : ['生成修改建议', Sparkles],
    ['检查当前补丁', FlaskConical],
    ['准备 PR 草稿', GitPullRequest],
    ['跟进 PR', GitPullRequest],
    ['下一步做什么', Compass],
  ]
  const chosen = [
    [0, 1, 2, 3],
    [2, 3, 0, 7],
    [3, 4, 2, 7],
    [4, 5, 7, 2],
    [5, 6, 7, 0],
  ][note?.work?.step ?? 0].map((k) => tools[k])
  if (issue && !issue.demo && (note?.work?.step ?? 0) <= 1)
    chosen.splice(1, 0, ['深度调查源码', Network])
  return chosen
}
function fingerprint(focus: Focus, preview?: Findings['preview']) {
  const { step, touched, ...work } = focus.note?.work ?? {}
  // Applying a checked diff merges only work. Evidence sign-off and the
  // separate reply draft are neither inputs to the diff nor overwritten.
  const patch = preview?.change.work?.check?.patch
  return JSON.stringify([focus.issue, work, !patch && focus.note?.verified, !patch && focus.note?.draft])
}
function Steps({ steps }: { steps: Trace[] }) {
  if (!steps.length) return null
  return (
    <div className="pi-trace">
      {steps.map(({ state, label }) => (
        <span key={label}>
          {state === 'running' ? (
            <LoaderCircle className="pi-spin" size={14} />
          ) : state === 'done' ? (
            <Check size={14} />
          ) : (
            <CircleAlert size={14} />
          )}
          {label}
        </span>
      ))}
    </div>
  )
}
type SessionRun = {
  busy?: string
  trace?: Trace[]
  result?: { data: Findings; base: string; context: string }
}

export default function AgentPanel(props: Props) {
  const { conversation, focus: page, open, close, showResults, onSearch, preferences } = props
  const selected = page.issue ? issueId(page.issue) : 'overview'
  const [override, setOverride] = useState<string>()
  const context = override ?? selected
  const readOnly = !!override && override !== 'overview'
  const focus = override ? { ...page, issue: undefined, note: undefined, workspace: false } : page
  const { issue, skills, note } = focus
  const sessions = usePiSessions(props, page.issue, props.sessionIssues, context)
  const { turns, thread, append: finish, storageError, memory } = sessions
  const [editing, setEditing] = useState(false)
  const [switching, setSwitching] = useState(false)
  const lookup = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    lookup.current?.abort()
    setSwitching(false)
    setOverride(undefined)
  }, [selected, page.workspace])
  const runs = useRef(new Map<string, AbortController>())
  const [activity, setActivity] = useState<Record<string, SessionRun>>({})
  const { busy = '', trace, result: current } = activity[thread] ?? {}
  // Capture this render's key: responses may finish while a different Issue
  // occupies the workspace. Only the originating chat receives its preview.
  function updateRun(change: Partial<SessionRun>) {
    setActivity(prev => ({ ...prev, [thread]: { ...prev[thread], ...change } }))
  }
  const setCurrent = (result: SessionRun['result']) => updateRun({ result })
  const setTrace = (trace: Trace[]) => updateRun({ trace })
  // An unbound discovery prompt can follow the list selection. Once a chat
  // exists, a draft belongs exclusively to its thread and sync scope.
  const draftKey = !focus.workspace && !turns.length && !busy && !sessions.selection[context] && thread === context
    ? localKey('pi-input:' + (conversation ? 'shared:' : '') + 'overview') : sessions.draftKey
  const [message, displayMessage] = useState('')
  useLayoutEffect(() => {
    try { displayMessage(sessionStorage.getItem(draftKey) ?? '') } catch { displayMessage('') }
  }, [draftKey])
  function setMessage(value: string) {
    if (value && draftKey === sessions.draftKey) sessions.pinThread()
    displayMessage(value)
    try {
      if (value) sessionStorage.setItem(draftKey, value)
      else sessionStorage.removeItem(draftKey)
    } catch { /* Keep the current input usable when storage is blocked. */ }
  }
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState(false)
  const { options, error: modelError, loading: loadingModels } = useModelProviders(!showcase)
  const [preferred, setProvider] = useLocal<string>('pi-provider', '')
  const provider = preferred || options[0]?.[0] || 'guided'
  // A configured default handles chat. Only an explicit choice made while
  // this panel is open can share CodeGraph source excerpts with a provider.
  const [graphProvider, setGraphProvider] = useState<string>()
  const canInvestigate = !showcase && !!issue && !issue.demo && focus.workspace
  const isGraphRequest = (text: string) => canInvestigate &&
    /深度调查|调查报告|调用链|调用关系|代码图谱|codegraph/i.test(text)
  const model = options.find(([id]) => id === provider)?.[1]
  const [confirm, setConfirm] = useState(false)
  const [wide, setWide] = useState(false)
  const memoryTarget = model ? JSON.stringify([provider, model]) : ''
  const attached = issue && model ? sharedMemory(memory, memoryTarget) : undefined
  const scroll = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const jump = useRef<number | null>(null)
  function pickThread(id: string, index?: number) {
    sessions.selectThread(id)
    jump.current = index ?? null
    input.current?.focus({ preventScroll: true })
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef<HTMLButtonElement>(null)
  const [viewport] = useState(() => window.matchMedia('(max-width: 1009px)'))
  const [compact, setCompact] = useState(viewport.matches)
  const choices = !model && !readOnly ? suggestions(focus) : []
  useEffect(() => {
    const resize = () => setCompact(viewport.matches)
    viewport.addEventListener('change', resize)
    resize()
    return () => viewport.removeEventListener('change', resize)
  }, [viewport])
  useLayoutEffect(() => {
    const modal = dialog.current
    // A native modal keeps the background inert but still lets the GitHub
    // search dialog open above Pi. Avoid triggering a phone's soft keyboard.
    function present() {
      if (modal?.isConnected) {
        modal.showModal()
        dismiss.current?.focus({ preventScroll: true })
      } else if (!modal) {
        input.current?.focus({ preventScroll: true })
      }
    }
    const above = document.querySelector('dialog[open]')
    if (above) above.addEventListener('close', present, { once: true })
    else present()
    return () => {
      above?.removeEventListener('close', present)
      modal?.close()
      // Restore focus on desktop or if the native target disappeared during a resize.
      queueMicrotask(() => {
        if (document.activeElement === document.body && !document.querySelector('dialog[open]'))
          document.querySelector<HTMLButtonElement>('.pi-toggle')?.focus({ preventScroll: true })
      })
    }
  }, [compact])
  useLayoutEffect(() => {
    return () => {
      lookup.current?.abort()
      for (const ctrl of runs.current.values()) ctrl.abort()
    }
  }, [])
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) close()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [close])
  useEffect(() => {
    const el = scroll.current
    if (!el) return
    const rows = el.querySelectorAll<HTMLElement>('.pi-turn')
    const selected = jump.current === null ? undefined : rows[jump.current]
    jump.current = null
    const last = rows[turns.length - 1]
    el.scrollTop = selected ? Math.max(0, selected.offsetTop - 15)
      : busy || confirm || !last ? el.scrollHeight : Math.max(0, last.offsetTop - 15)
  }, [thread, turns.length, busy, trace, confirm, compact, sessions.selection])
  useLayoutEffect(() => {
    setConfirm(false)
    setApplyError(false)
    setWide(false)
    setEditing(false)
    setGraphProvider(undefined)
  }, [thread])
  async function switchSession(id: string) {
    if (switching || applying) return
    if (id === 'overview' || id === selected && page.workspace) {
      setOverride(id === 'overview' ? id : undefined)
      return
    }
    const ref = sessionRef(id)
    if (!ref) return
    const ctrl = new AbortController()
    lookup.current = ctrl
    setOverride(id)
    setSwitching(true)
    try {
      const item = [...sessions.items, ...sessions.candidates].find(i => i.id === id)
      const target = item?.issue ?? (ref.demo ? demoIssues.find(i => issueId(i) === id)
        : await requestEvidence(ref, AbortSignal.any([ctrl.signal, AbortSignal.timeout(20000)])))
      if (ctrl.signal.aborted) return
      if (target && issueId(target) === id && await open(target)) {
        setOverride(undefined)
        sessions.remember(target)
      } else setOverride(id)
    } catch {
      if (!ctrl.signal.aborted) setOverride(id)
    } finally {
      if (!ctrl.signal.aborted) setSwitching(false)
    }
  }
  async function send(q: string, quick = false) {
    const text = q.trim()
    if (!text || busy || applying || readOnly || switching || runs.current.has(thread)) return
    sessions.pinThread()
    if (issue) sessions.remember(issue)
    if (!quick) setMessage('')
    setApplyError(false)
    setCurrent(undefined)
    setConfirm(false)
    setWide(false)
    const graphRequest = isGraphRequest(text)
    const conversational = !!model && !quick && (!graphRequest || graphProvider === provider)
    const plan = graphRequest || conversational ? [] : guidedPlan(text)
    const mode = conversational ? model : showcase ? '演示' : '快捷任务'
    const request = { q: text, mode, trace: [], context: thread }
    if (!graphRequest && !conversational && !plan.length) {
      finish({ ...request, answer: showcase
        ? '可以试试“分析当前 Issue”或“演练修复与验证”。'
        : '试试“调查相关源码”或“检查当前补丁”。开放式问答需要配置并选择模型 API。' })
      return
    }
    const ctrl = new AbortController()
    runs.current.set(thread, ctrl)
    updateRun({ busy: text, trace: [] })
    const data: Findings = {}
    let steps: Trace[] = []
    let incomplete = false
    try {
      if (graphRequest && issue) {
        const { investigateGraph } = await import('./graphRun')
        ctrl.signal.throwIfAborted()
        const graph = await investigateGraph({
          issue, work: note?.work ?? {}, signal: ctrl.signal,
          clue: text.replace(/深度调查源码|深度调查|调查报告|调用链|调用关系|代码图谱|codegraph/gi, '').trim(),
          advisor: conversational ? { name: model, choose: apiPlanner(focus, provider, attached) } : undefined,
          onProgress: (progress) => {
            steps = progress.map(({ label, state }) => ({ label, state }))
            if (!ctrl.signal.aborted) setTrace(steps)
          },
        })
        if (ctrl.signal.aborted) return
        data.issue = issue
        data.preview = {
          label: '查看并保存调查报告', text: graph.summary,
          change: { work: { graph, step: 1 } },
        }
        setCurrent({ data, base: fingerprint(focus, data.preview), context })
        // Synced chat may contain the answer, but never attach local snippets or the report.
        finish({ ...request, answer: [graph.guide?.caution, graph.summary,
          graph.analysis && '模型推测 · ' + graph.analysis].filter(Boolean).join('\n'), trace: steps })
        return
      }
      const answer = await runPi({
        text,
        tools: contributionTools(focus, text, data, conversational ? provider : undefined),
        plan,
        signal: ctrl.signal,
        history: modelHistory(turns, thread, mode),
        decide: conversational
          ? async (history, tools, signal) => {
              const picked = data.ranked?.map((i) => [
                i.repo,
                i.number,
                i.title,
                score(i, skills, focus.profile),
                i.pending ? '待核实' : '已有快照',
              ])
              const recent = picked
                ? [
                    ...history,
                    {
                      role: 'user' as const,
                      content: '候选项数据\n' + JSON.stringify(picked).slice(0, 2400),
                    },
                  ]
                : history
              return apiPlanner(focus, provider, attached)(recent, tools, signal)
            }
          : undefined,
        onIncomplete: () => { incomplete = true },
        onTrace: (t) => {
          if (!ctrl.signal.aborted) {
            steps = t
            setTrace(t)
          }
        },
      })
      if (ctrl.signal.aborted) return
      // Use the immutable focus captured at send time, even after a slow response.
      setCurrent({ data, base: fingerprint(focus, data.preview), context })
      finish({
        ...request,
        answer: answer || '任务已完成，请查看结果。',
        trace: steps,
        ...(incomplete ? { error: true } : {}),
      })
    } catch (e) {
      if (!ctrl.signal.aborted)
        finish({
          ...request,
          answer: e instanceof Error ? e.message : '操作未完成，请重试。',
          trace: steps,
          error: true,
        })
    } finally {
      if (!ctrl.signal.aborted) {
        updateRun({ busy: undefined })
        runs.current.delete(thread)
      }
    }
  }
  function stop() {
    runs.current.get(thread)?.abort()
    runs.current.delete(thread)
    updateRun({ busy: undefined, trace: [], result: undefined })
  }
  const { preview, ranked, next, search, source } = readOnly ? {} : current?.data ?? {}
  const target = current?.data.issue
  const stale = !!current && (!!preview || next !== undefined) && current.base !== fingerprint(focus, preview)
  const nextPR = preview?.change.work?.pr
  const previousPR = note?.work?.pr
  const overwrite =
    preview &&
    (preview.confirmMessage ||
      (preview.change.draft !== undefined && note?.draft !== undefined) ||
      (preview.change.work?.edited !== undefined &&
        note?.work?.edited !== undefined &&
        preview.change.work?.edited !== note.work.edited) ||
      (nextPR && previousPR && (
        (previousPR.title !== undefined && previousPR.title !== nextPR.title) ||
        (previousPR.body !== undefined && previousPR.body !== nextPR.body)
      )))
  async function apply() {
    if (!target || !preview || stale || applying || readOnly || switching) return
    if (overwrite && !confirm) {
      setConfirm(true)
      return
    }
    setApplyError(false)
    setApplying(true)
    try {
      if (!(await open(target, preview.change))) {
        setApplyError(true)
        return
      }
    } catch {
      setApplyError(true)
      return
    } finally {
      setApplying(false)
    }
    setCurrent(undefined)
    setConfirm(false)
    sessions.markApplied()
  }
  const actions = (small: boolean) => (
    <div className={small ? 'pi-quick' : 'pi-choices'}>
      {choices.map(([name, Icon]) => (
        <button disabled={!!busy || applying} key={name} onClick={() => send(name, true)}>
          <Icon size={16} />
          {name}
          {!small && <ArrowRight size={15} />}
        </button>
      ))}
    </div>
  )
  const content = (
    <div className="pi-layout">
      <PiShelf context={context} items={sessions.items} candidates={sessions.candidates}
        waiting={new Set(Array.from(runs.current.keys(), key => chatKey(key)?.issue ?? key))} disabled={applying || switching}
        hide={sessions.hide} select={id => void switchSession(id)} />
      <div className="pi-chat">
      <div className="pi-head">
        <IssueAI size={23} className="pi-logo" />
        <h2>Pi 助手</h2>
        {conversation && <small className="pi-shared">已开启同步</small>}
        <button
          className="icon"
          disabled={!!busy || applying || switching || !turns.length}
          data-tip="清空当前对话"
          aria-label="清空当前对话"
          onClick={() => {
            sessions.clearThread()
            setCurrent(undefined)
            setMessage('')
          }}
        >
          <Eraser />
        </button>
        <button ref={dismiss} className="icon" data-tip="关闭助手" aria-label="关闭助手" onClick={close}>
          <X />
        </button>
      </div>
      <div className="pi-context">
        <i />{' '}
        {issue ? (
          <>
            <b data-tip={issue.repo}>{issue.repo}</b>#{issue.number}
          </>
        ) : <b>{readOnly ? context.replace(/^demo:/, '') : '概览对话'}</b>}
        {issue && <button className="pi-recall" aria-label="编辑此 Issue 记忆" aria-expanded={editing}
          onClick={() => setEditing(!editing)} data-tip={memory.text ? '查看和编辑此 Issue 的记忆' : '记录此 Issue 的记忆'}>
          <BookOpen size={14} /> {attached ? '附带记忆' : memory.text ? '已记忆' : '记忆'}
        </button>}
      </div>
      {issue && <div className="pi-topic">
        <span>{issue.demo ? '演示 · ' : ''}{focus.workspace ? stages[note?.work?.step ?? 0] : '浏览中'}</span>
        <b data-tip={issue.title}>{issue.title}</b>
      </div>}
      {context !== 'overview' && <PiThreads key={context} threads={sessions.threads} current={thread}
        archive={sessions.deviceArchive} activity={activity} disabled={applying || switching}
        select={pickThread} create={readOnly ? undefined : () => {
          if (message && draftKey !== sessions.draftKey) {
            try {
              sessionStorage.setItem(sessions.draftKey, message)
              sessionStorage.removeItem(draftKey)
            } catch { /* Keep the original prompt if storage is full. */ }
          }
          sessions.startThread()
          input.current?.focus({ preventScroll: true })
        }} />}
      {editing && issue && <MemoryEditor key={context + memoryTarget} initial={memory} model={model} provider={memoryTarget}
        close={() => setEditing(false)} save={value => { sessions.saveMemory(value); setEditing(false) }} />}
      {switching && <div role="status" className="pi-status">正在打开 Issue…</div>}
      {readOnly && !switching && <div role="status" className="pi-status">暂时无法核实 Issue。{turns.length ? '当前仅可查看历史。' : ''}
        <button className="text-btn" disabled={switching} onClick={() => void switchSession(context)}>重试</button>
        <button className="text-btn" disabled={switching} onClick={() => setOverride(undefined)}>返回</button>
      </div>}
      <div className="pi-content" ref={scroll} aria-live="polite">
        {!model && !turns.length && !busy && !readOnly ? (
          <div className="pi-intro">
            <h3>快捷操作</h3>
            {actions(false)}
            <button className="pi-profile" onClick={preferences} data-tip="设置推荐偏好">
              <Settings2 size={15} />
              <span>{skills.slice(0, 3).join(' · ') || '设置推荐偏好'}</span>
              {skills.length > 3 && '+' + (skills.length - 3)}
            </button>
          </div>
        ) : (
          turns.map((t, j) => (
            <div className="pi-turn" key={j}>
              <div className="pi-user">{t.q}</div>
              <div className="pi-by">
                <IssueAI size={16} /> Pi <span>{t.mode}</span>
              </div>
              <Steps steps={t.trace} />
              <div className={'pi-answer' + (t.error ? ' pi-fail' : '')}>{t.answer}</div>
              {t.error && !readOnly && (
                <button
                  className="text-btn"
                  disabled={!!busy || applying}
                  onClick={() => send(t.q)}
                  hidden={!!t.context && t.context !== thread}
                >
                  重试
                </button>
              )}
            </div>
          ))
        )}
        {busy && (
          <div className="pi-pending">
            <div className="pi-user">{busy}</div>
            <Steps steps={trace ?? []} />
            <LoaderCircle className="pi-spin" size={16} />
            {trace?.some((step) => step.state === 'running') || !model
              ? '正在处理…'
              : '等待 ' + model.split(' · ')[0] + ' 响应…'}
          </div>
        )}
        {ranked?.map((i) => (
          <button className="pi-issue" key={issueId(i)} onClick={() => open(i, undefined, search ? 'search' : undefined)}>
            <span>
              {repoName(i)} #{i.number}
              <strong>{score(i, skills, focus.profile)} 分</strong>
            </span>
            <b>{i.title}</b>
            <small>
              {scoreParts(i, skills, focus.profile)
                .filter((p) => p.points)
                .map((p) => p.label)
                .join(' · ') || '未匹配偏好'}
            </small>
          </button>
        ))}
        {search && (
          <button
            className="text-btn pi-more"
            onClick={() => {
              showResults(search)
              close()
            }}
          >
            查看全部结果
            <ArrowRight size={16} />
          </button>
        )}
        {source && (
          <a className="pi-more" href={source.url + '#L' + source.line} target="_blank" rel="noreferrer">
            在 GitHub 查看第 {source.line} 行 ↗
          </a>
        )}
        {preview?.chinese && <p className="pi-note">GitHub 英文稿</p>}
        {preview?.text && (
          <pre className={'pi-preview' + (wide ? ' pi-expanded' : '')}>{preview.text}</pre>
        )}
        {preview?.chinese && <>
          <p className="pi-note">中文对照 · 仅本机</p>
          <pre lang="zh-CN" className={'pi-preview' + (wide ? ' pi-expanded' : '')}>{preview.chinese}</pre>
        </>}
        {preview?.text && (preview.text.length > 440 || preview.chinese) && (
          <button className="text-btn" onClick={() => setWide((v) => !v)}>
            {wide ? '收起预览' : '展开预览'}
          </button>
        )}
        {stale ? (
          <p className="pi-note">工作区内容已更新，请重新运行任务。</p>
        ) : target && preview ? (
          <div className="pi-apply">
            {confirm && (
              <p>
                {preview.confirmMessage ?? '此操作将替换已有内容。'}
                <button className="text-btn" onClick={() => setConfirm(false)}>
                  取消
                </button>
              </p>
            )}
            {applyError && <p role="alert">未能确认写入，请核对工作区后重试。</p>}
            <button className="btn primary" onClick={apply} disabled={applying}>
              {applying ? '正在应用…' : confirm ? '确认替换' : preview.label}
              <ArrowRight size={15} />
            </button>
          </div>
        ) : (
          target &&
          next !== undefined && (
            <button className="text-btn pi-more" onClick={() => open(target, { work: { step: next } })}>
              前往{stages[next]}
              <ArrowRight size={15} />
            </button>
          )
        )}
        {storageError && <p role="alert" className="pi-note">无法保存到本机，会话或记忆可能在刷新后丢失。</p>}
      </div>
      {!readOnly && <div className="pi-base">
        {!model && !!turns.length && actions(true)}
        {model && isGraphRequest(message) && (
          <label className="pi-note">
            <input type="checkbox" checked={graphProvider === provider}
              onChange={(event) => setGraphProvider(event.target.checked ? provider : undefined)} />
            允许 {model} 分析公开源码片段，关闭助手后失效
          </label>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void send(message)
          }}
        >
          <textarea
            aria-label="向 Pi 提问"
            maxLength={1200}
            ref={input}
            rows={2}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send(message)
              }
            }}
            placeholder={issue ? '询问当前 Issue…' : '向 Pi 提问…'}
          />
          <div className="pi-controls">
            {options.length ? (
              <Select
                label="助手模式"
                disabled={!!busy || applying}
                value={model ? provider : 'guided'}
                onChange={(id) => {
                  setProvider(id)
                  setGraphProvider(id)
                }}
                options={[...options, ['guided', '快捷任务']]}
              />
            ) : (
              !showcase && <small>{loadingModels ? '正在读取模型配置…' : modelError || '尚未配置模型 API'}</small>
            )}
            {!showcase && (
              <button type="button" data-tip="搜索 GitHub" aria-label="打开搜索条件" onClick={onSearch}>
                <Search size={16} />
              </button>
            )}
            {busy ? (
              <button type="button" className="pi-send" data-tip="停止" aria-label="停止" onClick={stop}>
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button className="pi-send" disabled={!message.trim() || applying} aria-label="发送">
                <ArrowUp size={18} />
              </button>
            )}
          </div>
        </form>
      </div>}
      </div>
    </div>
  )
  return compact ? (
    <dialog ref={dialog} className="pi-shell" aria-label="Pi 助手" onCancel={close}>
      {content}
    </dialog>
  ) : (
    <aside className="pi-shell" aria-label="Pi 助手">
      {content}
    </aside>
  )
}
