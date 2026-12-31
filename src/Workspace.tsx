import { downloadName } from './verification'
import { useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  GitPullRequest,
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
import {
  contributionReport,
  evidenceNotice,
  progress,
  saveFile,
  stages,
  states,
  type Stage,
  type StatusListener,
  type Work,
} from './workflow'
import { issueId, repoName, type Note } from './model'
import type { Issue } from './types'
import type { ActiveSession } from './cloudSync'

type WorkspaceProps = {
  committed: (id: string) => Promise<boolean>
  localCodex?: boolean
  cleanupSession?: ActiveSession
  issue: Issue
  refresh: () => void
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
  function patch(change: Partial<Work>) {
    update({ work: { ...change, touched: new Date().toISOString() } })
  }
  function go(n: Stage) {
    patch({ step: n })
    window.scrollTo(0, 0)
  }
  const common = { issue, work, update: patch, toast, go, ready, stale: props.stale }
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
      {(step === 1 || (step === 2 && work.codex)) && !issue.demo &&
        <CodexPanel {...common} analysis={analysis} key={issueId(issue)} localCodex={props.localCodex} verified={done[0] && !props.refreshing} />}
      {step === 1 && !work.codex && <Investigation {...common} />}
      {step === 2 && !work.codex && <Changes {...common} committed={props.committed} />}
      {step === 3 && <Verification {...common} />}
      {step === 4 && <PullRequest {...common} cleanupSession={props.cleanupSession} />}
      <div className="flow-footer">
        {step > 0 && (
          <button className="back" onClick={() => go((step - 1) as Stage)}>
            <ArrowLeft />
            {stages[step - 1]}
          </button>
        )}
        <span>{done.slice(0, 4).filter(Boolean).length} / 4 项提交准备已完成</span>
        {step < 4 && (
          <button className="btn primary" onClick={() => go((step + 1) as Stage)}>
            {stages[step + 1]}
            <ArrowRight />
          </button>
        )}
        {step === 4 && !ready && (
          <button className="btn" onClick={() => go(done.indexOf(false) as Stage)}>
            补齐{stages[done.indexOf(false)]}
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
  remove: (i: Issue) => void
  exit: () => void
}
export function Records({ notes, open, remove, exit }: RecordsProps) {
  const [removing, setRemoving] = useState('')
  const records = Object.values(notes)
    .filter((n) => n.work)
    .sort((a, b) => (b.work?.touched ?? '').localeCompare(a.work?.touched ?? ''))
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
          <b>{records.filter((n) => n.work?.pr?.tracked).length}</b> 个 PR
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
              <div key={key} className="record">
                <div>
                  <button onClick={() => open(i)}>{i.title}</button>
                  <p>
                    {repoName(i)} #{i.number} {i.demo ? ' · 演示' : ''} ·{' '}
                    {w.archived && '已归档 · '}{w.touched && new Date(w.touched).toLocaleString('zh-CN')}
                  </p>
                </div>
                <div className="rec-progress">
                  <span>{stages[w.step ?? 0]}</span>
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
            )
          })
        )}
      </section>
    </main>
  )
}
