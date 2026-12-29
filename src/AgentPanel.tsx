import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  CircleAlert,
  ClipboardList,
  Code2,
  Compass,
  FilePenLine,
  FlaskConical,
  GitPullRequest,
  LoaderCircle,
  MessageSquarePlus,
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
import { api, stages } from './workflow'
import { scoreParts } from './recommend'
import type { SearchResult } from './search'
import { contributionTools, guidedPlan, localPlanner, type Focus, type Findings } from './tasks'
import { runPi, type Trace } from './pi'

import type { AccountData, Turn } from './accountData'

type Props = {
  conversation?: ReturnType<AccountData['conversation']>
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
function fingerprint(focus: Focus) {
  const { step, touched, ...work } = focus.note?.work ?? {}
  return JSON.stringify([focus.issue, work, focus.note?.verified, focus.note?.draft])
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
export default function AgentPanel({ conversation, focus, open, close, showResults, onSearch, preferences }: Props) {
  const { issue, skills, note } = focus
  const context = issue ? issueId(issue) : 'overview'
  const [local, setLocal, storageError] = useLocal<Turn[]>('pi:' + context, [])
  const turns = conversation?.turns ?? local
  const setTurns = conversation?.setTurns ?? setLocal
  const [current, setCurrent] = useState<{ data: Findings; base: string }>()
  // Scope unsent text to this tab, account and task. Never include it in the
  // conversation store or send it when the user clicks a different shortcut.
  const draftKey = localKey('pi-input:' + context)
  const [message, displayMessage] = useState(() => {
    try { return sessionStorage.getItem(draftKey) ?? '' } catch { return '' }
  })
  function setMessage(value: string) {
    displayMessage(value)
    try {
      if (value) sessionStorage.setItem(draftKey, value)
      else sessionStorage.removeItem(draftKey)
    } catch { /* Keep the current input usable when storage is blocked. */ }
  }
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState(false)
  const [busy, setBusy] = useState('')
  const [trace, setTrace] = useState<Trace[]>([])
  const [model, setModel] = useState('')
  const [useModel, setUseModel] = useState(false)
  const [showInfo, setShowInfo] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [wide, setWide] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef<HTMLButtonElement>(null)
  const [viewport] = useState(() => window.matchMedia('(max-width: 1009px)'))
  const [compact, setCompact] = useState(viewport.matches)
  const choices = suggestions(focus)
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
  useEffect(() => {
    const ctrl = new AbortController()
    api<{ model: string }>('assistant', undefined, ctrl.signal)
      .then((c) => setModel(c.model))
      .catch(() => {})
    return () => {
      ctrl.abort()
      controller.current?.abort()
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
    const last = el.querySelectorAll<HTMLElement>('.pi-turn')[turns.length - 1]
    el.scrollTop = busy || confirm || !last ? el.scrollHeight : Math.max(0, last.offsetTop - 15)
  }, [turns, busy, trace, confirm, compact])
  function finish(turn: Turn) {
    setTurns((prev) => [...prev.slice(-9), turn])
  }
  async function send(q: string, quick = false) {
    const text = q.trim()
    if (!text || busy || applying) return
    if (!quick) setMessage('')
    setApplyError(false)
    setCurrent(undefined)
    setConfirm(false)
    setShowInfo(false)
    setWide(false)
    const graphRequest = !showcase && issue && !issue.demo && focus.workspace &&
      /深度调查|调查报告|调用链|调用关系|代码图谱|codegraph/i.test(text)
    const plan = graphRequest ? ['investigate_graph'] : guidedPlan(text)
    const conversational = useModel && !quick
    const mode = conversational ? model : '快捷任务'
    const request = { q: text, mode, trace: [] }
    if (!conversational && !plan.length) {
      finish({
        ...request,
        answer: showcase
          ? '可以试试“分析当前 Issue”“推荐当前列表前 3 条”或“演练修复与验证”。演示版使用内置快捷任务。'
          : '快捷模式支持搜索、推荐、分析、调查、留言、检查补丁和准备 PR。试试“帮我找 Python 新手任务”。开放式问答需要启用模型。',
      })
      return
    }
    if (!useModel && !issue?.demo && plan.includes('suggest_patch') && !plan.includes('find_source')) {
      finish({
        ...request,
        answer:
          '真实代码建议需要本机模型。你可以先手动修改，再让我检查补丁。点击下方的“快捷任务”查看模型配置。',
      })
      return
    }
    const ctrl = new AbortController()
    controller.current = ctrl
    setBusy(text)
    setTrace([])
    const data: Findings = {}
    const base = fingerprint(focus)
    let steps: Trace[] = []
    try {
      if (graphRequest && issue) {
        const { investigateGraph } = await import('./graphRun')
        ctrl.signal.throwIfAborted()
        const graph = await investigateGraph({
          issue, work: note?.work ?? {}, signal: ctrl.signal,
          clue: text.replace(/深度调查源码|深度调查|调查报告|调用链|调用关系|代码图谱|codegraph/gi, '').trim(),
          advisor: conversational ? { name: model, choose: localPlanner(focus) } : undefined,
          onProgress: (progress) => {
            steps = progress.map(({ label, state }) => ({ label, state }))
            setTrace(steps)
          },
        })
        if (ctrl.signal.aborted) return
        data.issue = issue
        data.preview = {
          label: '查看并保存调查报告', text: graph.summary,
          change: { work: { graph, step: 1 } },
        }
        setCurrent({ data, base })
        // Synced chat may contain the answer, but never attach local snippets or the report.
        finish({ ...request, answer: [graph.guide?.caution, graph.summary,
          graph.analysis && '模型推测 · ' + graph.analysis].filter(Boolean).join('\n'), trace: steps })
        return
      }
      const answer = await runPi({
        text,
        tools: contributionTools(focus, text, data, useModel),
        plan,
        signal: ctrl.signal,
        history: turns
          .filter((t) => !t.error)
          .flatMap((t) => [
            { role: 'user' as const, content: t.q },
            { role: 'assistant' as const, content: t.answer.slice(0, 2600) },
          ]),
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
              return localPlanner(focus)(recent, tools, signal)
            }
          : undefined,
        onTrace: (t) => {
          if (!ctrl.signal.aborted) {
            steps = t
            setTrace(t)
          }
        },
      })
      if (ctrl.signal.aborted) return
      setCurrent({ data, base })
      finish({ ...request, answer: answer || '任务已完成，请查看结果。', trace: steps })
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
        setBusy('')
        controller.current = null
      }
    }
  }
  function stop() {
    controller.current?.abort()
    controller.current = null
    setBusy('')
    setTrace([])
    setCurrent(undefined)
  }
  const { preview, ranked, next, search, source } = current?.data ?? {}
  const target = current?.data.issue
  const stale = !!current && (!!preview || next !== undefined) && current.base !== fingerprint(focus)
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
    if (!target || !preview || stale || applying) return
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
    setTurns((prev) =>
      prev.map((t, k) =>
        k === prev.length - 1
          ? { ...t, trace: [...t.trace, { label: '已应用到本地工作区', state: 'done' }] }
          : t,
      ),
    )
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
    <>
      <div className="pi-head">
        <span className="pi-orb">
          <Sparkles size={16} />
        </span>
        <h2>Pi 助手</h2>
        {conversation && <small className="pi-shared">云端对话</small>}
        <button
          className="icon"
          disabled={!!busy || applying}
          title="清空当前对话"
          aria-label="清空当前对话"
          onClick={() => {
            setTurns([])
            setCurrent(undefined)
            setMessage('')
            setShowInfo(false)
          }}
        >
          <MessageSquarePlus />
        </button>
        <button ref={dismiss} className="icon" title="关闭助手" aria-label="关闭助手" onClick={close}>
          <X />
        </button>
      </div>
      <div className="pi-context">
        <i />{' '}
        {search ? (
          <>
            <b>GitHub 搜索</b> · 公开 Issue
          </>
        ) : issue ? (
          <>
            <b title={issue.repo}>{repoName(issue)}</b>#{issue.number}
            {issue.demo ? ' · 演示' : ''}
          </>
        ) : (
          '发现 Issue'
        )}
        {!search && focus.workspace && <span>{stages[note?.work?.step ?? 0]}</span>}
      </div>
      <div className="pi-content" ref={scroll} aria-live="polite">
        {!turns.length && !busy ? (
          <div className="pi-intro">
            <h3>快捷操作</h3>
            {actions(false)}
            <button className="pi-profile" onClick={preferences} title="设置推荐偏好">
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
                <Sparkles size={15} /> Pi <span>{t.mode}</span>
              </div>
              <Steps steps={t.trace} />
              <div className={'pi-answer' + (t.error ? ' pi-fail' : '')}>{t.answer}</div>
              {t.error && (
                <button
                  className="text-btn"
                  disabled={!!busy || applying}
                  onClick={() => send(t.q, t.mode === '快捷任务')}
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
            <Steps steps={trace} />
            <LoaderCircle className="pi-spin" size={16} />
            正在处理…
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
        {preview?.text && (
          <pre className={'pi-preview' + (wide ? ' pi-expanded' : '')}>{preview.text}</pre>
        )}
        {preview?.text && preview.text.length > 440 && (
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
        {storageError && <p className="pi-note">本地存储已满，当前对话可能在刷新后丢失。</p>}
      </div>
      <div className="pi-base">
        {!!turns.length && actions(true)}
        {showInfo && (
          <div className="pi-info">
            快捷任务由规则匹配，无需模型。
            {showcase
              ? '演示数据和所有工具均在浏览器内运行。'
              : model
                ? '服务端 Ollama 会读取最近对话、任务摘要和工具结果。生成代码建议时会读取所选文件。搜索词会发往 GitHub。'
                : '搜索词会发往 GitHub。配置 CONTRIBLENS_OLLAMA_MODEL 并重启服务后可使用 Ollama。'}
          </div>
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
            placeholder={focus.workspace ? '例如，帮我检查补丁…' : showcase ? '例如，推荐当前列表前 3 条…' : '例如，帮我找 Python 新手任务…'}
          />
          <div className="pi-controls">
            {model ? (
              <Select
                label="助手模式"
                disabled={!!busy || applying}
                value={useModel ? 'model' : 'guided'}
                onChange={(mode) => {
                  setUseModel(mode === 'model')
                  setShowInfo(mode === 'model')
                }}
                options={[['guided', '快捷任务'], ['model', model]]}
              />
            ) : (
              <button type="button" onClick={() => setShowInfo(!showInfo)}>
                快捷任务 <ChevronDown size={13} />
              </button>
            )}
            {!showcase && (
              <button type="button" title="搜索 GitHub" aria-label="打开搜索条件" onClick={onSearch}>
                <Search size={16} />
              </button>
            )}
            {busy ? (
              <button type="button" className="pi-send" title="停止" aria-label="停止" onClick={stop}>
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button className="pi-send" disabled={!message.trim() || applying} aria-label="发送">
                <ArrowUp size={18} />
              </button>
            )}
          </div>
        </form>
      </div>
    </>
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
