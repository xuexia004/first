import { downloadName } from './verification'
import { Fragment, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  GitPullRequest,
  MessageSquare,
  RefreshCw,
  Route,
  Trash2,
} from 'lucide-react'
import { SaveButton, SourceLink } from './IssueList'
import { Review } from './Review'
import { Investigation, Changes, Verification } from './Steps'
import { CodexPanel } from './CodexPanel'
import { ContributionGuide } from './ContributionGuide'
import type { Analysis } from './ChecklistPanel'
import { PullRequest } from './PullRequest'
import { Feedback, ReplyCount } from './FeedbackPanel'
import { statusOnly } from './feedback'
import { hasRecentFeedback, rememberFeedback, requestPage, requestPR } from './feedbackStore'
import {
  contributionReport,
  evidenceNotice,
  preparationGap,
  progress,
  saveFile,
  staleTracking,
  stages,
  states,
  type Stage,
  type StatusListener,
  type Tracked,
  type Work,
} from './workflow'
import { issueId, repoName, type Note } from './model'
import type { Issue } from './types'
import type { ActiveSession } from './cloudSync'

type WorkspaceProps = {
  committed: (id: string) => Promise<boolean>
  localCodex?: boolean
  jobToken?: string
  cleanupSession?: ActiveSession
  issue: Issue
  refresh: () => void
  recheck: (mode: 'auto' | 'preflight') => Promise<boolean>
  onStatus: StatusListener
  refreshing: boolean
  evidenceFailure?: string
  stale?: boolean
  note?: Note
  update: (patch: Partial<Note>) => void
  back: () => void
  toggle: () => void
  toast: (message: string) => void
}

export function Workspace(props: WorkspaceProps) {
  const { issue, note, update, back, toggle, toast } = props
  const work = note?.work ?? {}
  const step = work.step ?? 0
  const [analysis, report] = useState<Analysis>()
  const notice = evidenceNotice(issue, work)
  const done = progress(work, note?.verified ?? [], issue)
  const ready = !props.refreshing && done.slice(0, 4).every(Boolean)
  const gap = preparationGap(work, done)
  const checking = !!(work.check?.jobId && props.jobToken)
  function patch(change: Partial<Work>) {
    update({ work: { ...change, touched: new Date().toISOString() } })
  }
  function go(n: Stage) {
    patch({ step: n })
    window.scrollTo(0, 0)
  }
  const common = { issue, work, update: patch, toast, go, ready, stale: props.stale, jobToken: props.jobToken }
  return (
    <main className="wrap review workspace">
      <div className="backbar">
        <button className="back" onClick={back}>
          <ArrowLeft />
          返回列表
        </button>
        <span>
          {repoName(issue)} &nbsp; / &nbsp; #{issue.number}
        </span>
        <SourceLink issue={issue} />
        <button
          className="text-btn export"
          disabled={props.stale || props.refreshing || !!notice}
          data-tip={notice || undefined}
          onClick={() =>
            saveFile(
              downloadName(issue, work.ref, 'md', work.check?.digest),
              contributionReport(issue, work, note?.verified ?? [], note?.draft),
            )
          }
        >
          <Download />
          导出记录
        </button>
        <SaveButton saved={!!note?.saved} onClick={toggle} />
      </div>
      <h1>{issue.title}</h1>
      {!issue.demo && <ContributionGuide key={issueId(issue)} repo={issue.repo} number={issue.number}
        report={report} packed={!!work.codex}
        sha={work.codex?.task.baseSha || work.ref} review={step === 4} />}
      {step !== 0 && notice && (
        <p role="alert" className="pr-alert">{notice} {props.evidenceFailure} <button className="text-btn" onClick={() => go(0)}>返回核对</button></p>
      )}
      {step > 2 && work.codex && work.codex.updatedAt !== issue.updatedAt &&
        <p role="alert" className="pr-alert">当前成果基于旧版 Issue。<button className="text-btn" onClick={() => go(1)}>回到任务包</button></p>}
      <div className="flow" aria-label="贡献步骤">
        {stages.map((s, k) => (
          <button
            key={s}
            onClick={() => go(k as Stage)}
            className={done[k] ? 'done' : ''}
            aria-current={step === k ? 'step' : undefined}
          >
            <span>{done[k] ? <Check size={15} /> : k + 1}</span>
            {s}
            {k !== 4 && <ChevronRight className="flow-next" />}
          </button>
        ))}
      </div>
      {step === 0 && <Review {...props} />}
      {checking && step !== 3 && <p className="pr-alert">
        本机复测已关联当前补丁。<button className="text-btn" onClick={() => go(3)}>查看或停止复测</button>
      </p>}
      {work.codex?.jobId && step !== 1 && step !== 2 && <p className="pr-alert">
        已关联本机 Codex 任务。<button className="text-btn" onClick={() => go(2)}>查看执行与回收</button>
      </p>}
      {!checking && (step === 1 || (step === 2 && (work.codex || work.path))) && !issue.demo &&
        <CodexPanel {...common} analysis={analysis} key={issueId(issue)} localCodex={props.localCodex} verified={done[0] && !props.refreshing} />}
      {step === 1 && !work.codex && !checking && <Investigation {...common} />}
      {step === 2 && !work.codex && !checking && <Changes {...common} committed={props.committed} />}
      {step === 3 && <Verification key={issueId(issue) + ':' + work.check?.digest} {...common}
        localCodex={props.localCodex} />}
      {step === 4 && <PullRequest {...common} recheck={props.recheck} refreshing={props.refreshing}
        reviewIssue={!done[0] && !issue.demo ? () => go(0) : undefined}
        cleanupSession={props.cleanupSession} />}
      <div className="flow-footer">
        {step > 0 && (
          <button className="back" onClick={() => go((step - 1) as Stage)}>
            <ArrowLeft />
            {stages[step - 1]}
          </button>
        )}
        <span>{done.slice(0, 4).filter(Boolean).length} / 4 项提交准备已完成</span>
        {step >= 2 && gap && <button className="text-btn preparation-gap" onClick={() => {
          go(gap[0])
          const field = gap[2]
          if (field) requestAnimationFrame(() => document.getElementById(field)?.focus())
        }}>{gap[1]}</button>}
        {step < 4 && (
          <button className="btn primary" onClick={() => go((step + 1) as Stage)}>
            {stages[step + 1]}
            <ArrowRight />
          </button>
        )}
      </div>
    </main>
  )
}

type RecordsProps = {
  notes: Record<string, Note>
  open: (i: Issue) => void
  onStatus: (i: Issue, status: Tracked) => void
  remove: (i: Issue) => void
  exit: () => void
}
export function Records({ notes, open, remove, exit, onStatus }: RecordsProps) {
  const [removing, setRemoving] = useState('')
  const [expanded, expand] = useState('')
  const [busy, setBusy] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [message, report] = useState('')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const records = Object.values(notes)
    .filter((n) => n.work)
    .sort((a, b) => (b.work?.touched ?? '').localeCompare(a.work?.touched ?? ''))
  const linked = records.filter(n => !n.issue.demo && n.work?.pr?.tracked)
  async function check(targets: Note[], batch = false) {
    if (pending.current) return
    const ctrl = new AbortController()
    pending.current = ctrl
    let ok = 0
    let completed = 0
    report('')
    // Do not fan out an account's entire history against the anonymous GitHub quota.
    for (const { issue, work } of targets) {
      const id = issueId(issue)
      const pr = work?.pr?.tracked
      const at = Date.now()
      setBusy(id)
      if (batch) report('正在检查 ' + (completed + 1) + ' / ' + targets.length)
      try {
        if (pr) {
          const data = await requestPR(issue, pr.number, ctrl.signal)
          if (ctrl.signal.aborted) return
          if (staleTracking(pr, data)) throw Error('GitHub 返回旧状态，保留上次记录。')
          onStatus(issue, statusOnly(data))
          if (!data.feedback) throw Error('未能核实讨论，请稍后重试。')
          await rememberFeedback(issue, pr.number, data.feedback, at)
          if (Object.values(data.feedback.parts).some(part => !part))
            throw Error('部分来源未能核实，请展开查看。')
        } else {
          await requestPage(issue, undefined, 'issue', ctrl.signal)
        }
        if (ctrl.signal.aborted) return
        setErrors(old => ({ ...old, [id]: '' }))
        ok++
      } catch (err) {
        if (ctrl.signal.aborted) return
        const reason = err instanceof Error && ['Error', 'RateLimitError'].includes(err.name) ? err.message : '暂时无法读取，已保留上次记录。'
        setErrors(old => ({ ...old, [id]: reason }))
        if (err instanceof Error && err.name === 'RateLimitError') break
      }
      completed++
    }
    if (ctrl.signal.aborted) return
    pending.current = null
    setBusy('')
    if (batch) report('已核对 ' + ok + ' / ' + targets.length + ' 个 PR' + (ok < targets.length ? '，其余待重试' : ''))
  }
  return (
    <main className="wrap discover">
      <section className="hero">
        <div className="eyebrow">
          <span />
          CONTRIBUTIONS
        </div>
        <h1>贡献记录</h1>
        <div className="stats">
          共 <b>{records.length}</b> 个任务，正在跟进{' '}
          <b>{linked.length}</b> 个真实 PR
          {linked.length > 0 && <div className="feedback-batch">
            <button className="text-btn" disabled={!!busy} onClick={() => void check(linked, true)}>
              <RefreshCw size={15} />检查全部 PR 回复</button>
            <span role="status">{message}</span>
          </div>}
        </div>
      </section>
      <section className="card records">
        {!records.length ? (
          <div className="empty">
            <Route />
            <h2>从一条 Issue 开始</h2>
            <p>进入工作区后，你可以在这里继续调查、修改和跟进 PR。</p>
            <button className="btn primary" onClick={exit}>
              发现 Issue
              <ArrowRight />
            </button>
          </div>
        ) : (
          records.map((n) => {
            const i = n.issue,
              key = issueId(i),
              w = n.work!,
              pr = w.pr?.tracked
            const steps = progress(w, n.verified ?? [], i)
            return (
              <Fragment key={key}>
              <div className="record">
                <div>
                  <button onClick={() => open(i)}>{i.title}</button>
                  <p>
                    {repoName(i)} #{i.number} {i.demo ? ' · 演示' : ''} ·{' '}
                    {w.archived && '已归档 · '}{w.touched && new Date(w.touched).toLocaleString('zh-CN')}
                  </p>
                  {errors[key] && <p className="feedback-warning" role="alert">{errors[key]}</p>}
                </div>
                <div className="rec-progress">
                  <span>{w.check?.jobId ? '本机复测' : w.codex?.jobId ? '本机 Codex' : stages[w.step ?? 0]}</span>
                  <div>
                    {steps.map((ok, k) => (
                      <i key={k} className={ok ? 'ok' : ''} />
                    ))}
                  </div>
                </div>
                <span className="rec-state">
                  <GitPullRequest />
                  {pr ? '#' + pr.number + ' · ' + states[pr.state] : '未关联 PR'}
                </span>
                {!i.demo && <button className="text-btn record-replies" aria-expanded={expanded === key}
                  onClick={() => {
                    expand(expanded === key ? '' : key)
                    if (expanded !== key && !pending.current && !hasRecentFeedback(i, pr?.number)) void check([n])
                  }}>
                  <MessageSquare size={15} />{busy === key ? '核对中…' : pr ? '回复与评审' : 'Issue 回复'}
                  <ReplyCount issue={i} pr={pr?.number} />
                </button>}
                {removing === key ? (
                  <div className="remove-record">
                    <button className="text-btn" onClick={() => setRemoving('')}>
                      取消
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        remove(i)
                        setRemoving('')
                      }}
                    >
                      删除工作记录
                    </button>
                  </div>
                ) : (
                  <>
                    <button className="btn" onClick={() => open(i)}>
                      继续
                      <ArrowRight />
                    </button>
                    <button
                      className="icon"
                      data-tip="删除工作记录，保留收藏与留言草稿"
                      aria-label="删除工作记录"
                      onClick={() => setRemoving(key)}
                    >
                      <Trash2 />
                    </button>
                  </>
                )}
              </div>
              {!i.demo && expanded === key && <Feedback key={pr?.number ?? 'issue'} issue={i} pr={pr?.number}
                busy={!!busy} refresh={() => void check([n])} />}
              </Fragment>
            )
          })
        )}
      </section>
    </main>
  )
}
