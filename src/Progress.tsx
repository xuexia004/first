import { useState } from 'react'
import {
  Archive,
  ArrowRight,
  BookOpen,
  ChevronRight,
  CircleDashed,
  ListTodo,
  MessageSquare,
  RotateCw,
} from 'lucide-react'
import { issueId, repoName, type Note } from './model'
import type { Issue } from './types'
import { api, evidenceNotice, progress, stages, states, type StatusListener } from './workflow'
import { timeText, type Thread } from './discovery'

export function activeTasks(notes: Record<string, Note>) {
  return Object.values(notes)
    .filter((n) => n.work && !n.work.archived && n.work.pr?.tracked?.state !== 'merged')
    .sort((a, b) => (b.work?.touched ?? '').localeCompare(a.work?.touched ?? ''))
}
type Props = { tasks: Note[]; open: (i: Issue) => void; list: () => void }
export function OpenTasks({ tasks, open, list, current }: Props & { current: Issue }) {
  return (
    <div className="task-switch" aria-label="进行中的任务">
      <button onClick={list} className="task-index">
        <ListTodo size={16} />
        全部进行中 · {tasks.length}
      </button>
      <div>
        {tasks.map(({ issue }) => (
          <button
            key={issueId(issue)}
            onClick={() => open(issue)}
            data-tip={issue.title}
            aria-current={issueId(issue) === issueId(current) ? 'page' : undefined}
          >
            <CircleDashed size={14} />
            {issue.repo.split('/')[1]} #{issue.number}
          </button>
        ))}
      </div>
    </div>
  )
}

export const origins = { trends: 'GitHub 热榜', feed: '首页推荐', search: 'GitHub 搜索', scan: '仓库扫描', demo: '演示练习' }
function TrackedRow({ note, open, archive, onStatus }: {
  note: Note; open: () => void; archive: () => void; onStatus: StatusListener
}) {
  const { issue, work = {} } = note
  const [latest, set] = useState<Thread>()
  const [loading, busy] = useState(false)
  const [error, failed] = useState(false)
  const pr = work.pr?.tracked
  const steps = progress(work, note.verified ?? [], issue)
  async function check() {
    busy(true)
    failed(false)
    try {
      const status = await api<Thread>(
        'issue-status?' + new URLSearchParams({ repo: issue.repo, number: String(issue.number) }),
      )
      if (status.repo.toLowerCase() !== issue.repo.toLowerCase() || status.number !== issue.number)
        throw Error('来源不匹配。')
      if (Date.parse(status.updatedAt) < Date.parse(issue.updatedAt)) {
        failed(true)
        return
      }
      set(status)
      onStatus(issue, status)
    } catch {
      onStatus(issue)
      failed(true)
    } finally {
      busy(false)
    }
  }
  return (
    <article className="task-row">
      <div className="task-info">
        <div>
          {work.via && <small>{origins[work.via]}</small>}
          {issue.demo ? (
            repoName(issue)
          ) : (
            <a href={'https://github.com/' + issue.repo} target="_blank" rel="noreferrer">
              {issue.repo}
            </a>
          )}
          <a href={issue.url || undefined} target="_blank" rel="noreferrer">
            #{issue.number} {issue.demo ? '' : '↗'}
          </a>
          <span>
            <MessageSquare size={13} /> {latest?.comments ?? issue.comments}
          </span>
        </div>
        <button onClick={open}>{latest?.title || issue.title}</button>
        <p>
          上次处理 {timeText(work.touched)} · {pr ? 'PR #' + pr.number + ' ' + states[pr.state] : '未关联 PR'}
          {latest && (
            <>
              {' '}
              · {latest.state === 'closed' ? '已关闭' : '开放中'} · {timeText(latest.updatedAt)} 更新
              {work.evidenceAlert && <strong> · 有变化，请核对</strong>}
            </>
          )}
          {error && <strong> · 状态读取失败</strong>}
          {!latest && work.evidenceAlert && <strong> · {evidenceNotice(issue, work)}</strong>}
        </p>
      </div>
      <div className="rec-progress">
        <span>{stages[work.step ?? 0]}</span>
        <div>
          {steps.map((ok, k) => (
            <i key={k} className={ok ? 'ok' : ''} />
          ))}
        </div>
      </div>
      <div className="task-actions">
        {!issue.demo && (
          <button
            className="icon"
            aria-label="追踪最新状态"
            data-tip="追踪最新状态"
            onClick={check}
            disabled={loading}
          >
            <RotateCw className={loading ? 'spinning' : ''} />
          </button>
        )}
        <button className="icon" aria-label="移入贡献记录" data-tip="归档，保留贡献记录" onClick={archive}>
          <Archive />
        </button>
        <button className="btn" onClick={open}>
          继续
          <ChevronRight size={16} />
        </button>
      </div>
    </article>
  )
}

export function Progress({
  tasks,
  open,
  list,
  archive,
  records,
  onStatus,
}: Props & {
  archive: (i: Issue) => void
  records: () => void
  onStatus: StatusListener
}) {
  return (
    <main className="wrap task-center">
      <div className="task-title">
        <h1>
          进行中 <small>{tasks.length}</small>
        </h1>
        <button className="text-btn" onClick={records}>
          <BookOpen />
          全部贡献记录
        </button>
      </div>
      {tasks.length ? (
        <section className="card">
          {tasks.map((n) => (
            <TrackedRow
              key={issueId(n.issue)}
              note={n}
              onStatus={onStatus}
              archive={() => archive(n.issue)}
              open={() => open(n.issue)}
            />
          ))}
        </section>
      ) : (
        <section className="card empty">
          <ListTodo size={32} />
          <h2>还没有进行中的 Issue</h2>
          <p>从发现页进入工作区后，就能在这里继续处理。</p>
          <button className="btn primary" onClick={list}>
            发现 Issue
            <ArrowRight />
          </button>
        </section>
      )}
    </main>
  )
}
