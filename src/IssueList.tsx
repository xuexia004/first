import { Repository } from './Repository'
import { dateText } from './discovery'
import type { MatchProfile } from './recommend'
import { stages } from './workflow'
import { Fragment, useRef, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import {
  ArrowDownWideNarrow,
  ArrowRight,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  CircleDot,
  CircleHelp,
  FilePenLine,
  Github,
  GitPullRequest,
  MessageSquare,
  SearchX,
  Sparkles,
  Star,
  UserRound,
} from 'lucide-react'
import { Select } from './Controls'
import { assignees, excerpt, issueId, pullRequests, repoName, score, statuses, type Note } from './model'
import { category, prStatus, scoreParts } from './recommend'
import type { Issue } from './types'

export const pageSize = 8

export function SaveButton({ saved, onClick }: { saved: boolean; onClick: () => void }) {
  const name = saved ? '取消收藏' : '收藏 Issue'
  return (
    <button className="icon save" aria-label={name} title={name} onClick={onClick} aria-pressed={saved}>
      <Bookmark size={19} fill={saved ? 'currentColor' : 'none'} />
    </button>
  )
}

function Tag({ label }: { label: string }) {
  const color = /doc/i.test(label)
    ? 'blue'
    : /first|beginner/i.test(label)
      ? 'purple'
      : /bug/i.test(label)
        ? 'red'
        : /feature|enhancement|wanted/i.test(label)
          ? 'green'
          : ''
  return (
    <span className={'tag ' + color} title={label}>
      {label}
    </span>
  )
}

function ScoreRing({ n }: { n: number }) {
  return (
    <span className="score-ring" title={`推荐分 ${n} / 100`}>
      <svg viewBox="0 0 42 42" aria-hidden="true">
        <circle cx="21" cy="21" r="18" stroke="#efebe5" />
        <circle cx="21" cy="21" r="18" pathLength="100" stroke="currentColor" strokeDasharray={n + ' 100'} />
      </svg>
      {n}
    </span>
  )
}

// On small screens we only fetch repository details after an explicit tap.
const smallScreen = matchMedia('(max-width: 859px)')
function listenToScreen(update: () => void) {
  smallScreen.addEventListener('change', update)
  return () => smallScreen.removeEventListener('change', update)
}

type ListProps = {
  children: ReactNode
  profile: MatchProfile
  mixed: boolean
  items: Issue[]
  notes: Record<string, Note>
  skills: string[]
  selection: Issue | undefined
  page: number
  go: (page: number) => void
  expanded: boolean
  select: (issue: Issue, expand: boolean) => void
  save: (i: Issue) => void
  repo: string
  setRepo: (s: string) => void
  repos: Issue[]
  starCount: (issue: Issue) => number | undefined
  sort: string
  setSort: (s: string) => void
  open: () => void
  drafts: boolean
}
export function IssueList({
  children,
  profile,
  mixed,
  items,
  notes,
  skills,
  selection,
  page,
  go,
  expanded,
  select,
  save,
  repo,
  setRepo,
  repos,
  sort,
  starCount,
  setSort,
  open,
  drafts,
}: ListProps) {
  const compact = useSyncExternalStore(listenToScreen, () => smallScreen.matches)
  const rows = items.slice(page * pageSize, (page + 1) * pageSize)
  const pages = Math.ceil(items.length / pageSize)
  const ref = useRef<HTMLDivElement>(null)

  function move(e: KeyboardEvent, i: number) {
    if (!compact && e.key === 'Enter' && selection && issueId(selection) === issueId(rows[i])) {
      e.preventDefault()
      open()
      return
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
    e.preventDefault()
    const next = page * pageSize + i + (e.key === 'ArrowDown' ? 1 : -1)
    if (!items[next]) return
    go(Math.floor(next / pageSize))
    select(items[next], !compact)
    requestAnimationFrame(() =>
      ref.current?.querySelectorAll<HTMLButtonElement>('.issue')[next % pageSize]?.focus(),
    )
  }

  return (
    <>
      <section className="card list-card" aria-label="Issue 列表">
        <header className="list-head">
          <h2>
            {drafts ? '已存草稿' : '候选 Issue'} <small>{items.length}</small>
          </h2>
          <Select
            value={repo}
            label="选择仓库"
            onChange={setRepo}
            options={[['', '全部仓库'], ...repos.map((i): [string, string] => [i.repo, repoName(i)])]}
          />
          <Select
            value={sort}
            label="排序"
            onChange={setSort}
            icon={<ArrowDownWideNarrow size={16} />}
            options={[
              ...(mixed ? [['mixed', '综合推荐'] as [string, string]] : []),
              ['rank', '推荐分'],
              ['recent', '最近更新'],
              ['comments', '评论数'],
              ['stars', 'Star 数'],
            ]}
          />
        </header>
        <div ref={ref}>
          {rows.map((issue, index) => {
            const id = issueId(issue)
            const stars = starCount(issue)
            const current = !!selection && issueId(selection) === id && (!compact || expanded)
            return (
              <Fragment key={id}>
                <div className={'entry' + (current ? ' selected' : '')}>
                  <button
                    className="issue"
                    aria-current={compact ? undefined : current}
                    aria-expanded={compact ? current : undefined}
                    onClick={(event) => {
                      select(issue, !compact || !current)
                      if (!compact) return
                      const button = event.currentTarget
                      // Expanding another row may also collapse the one above it.
                      requestAnimationFrame(() =>
                        button.scrollIntoView({ block: current ? 'nearest' : 'start' }),
                      )
                    }}
                    onKeyDown={(e) => move(e, index)}
                  >
                    {drafts ? <FilePenLine className="dot" /> : <CircleDot className="dot" />}
                    <span className="row-body">
                      <b title={issue.title}>{issue.title}</b>
                      <span className="meta">
                        <span className="repo-name" title={issue.repo}>
                          {repoName(issue)}
                        </span>
                        <span>#{issue.number}</span>
                        {stars !== undefined && (
                          <span className="star-value" title={issue.demo ? '演示 Star 数' : '仓库 Star 数'}>
                            <Star size={13} aria-label="Star" />{stars.toLocaleString('en-US')}
                          </span>
                        )}
                        {issue.demo && items.some((i) => !i.demo) && <span>演示</span>}
                        {issue.language && <span className="list-language">{issue.language}</span>}
                        {issue.labels.slice(0, 2).map((l) => (
                          <Tag key={l} label={l} />
                        ))}
                      </span>
                    </span>
                    <span className="issue-updated" title={dateText(issue.updatedAt)}>
                      {issue.demo
                        ? ''
                        : new Date(issue.updatedAt).toLocaleDateString('zh-CN', {
                            month: 'short',
                            day: 'numeric',
                          })}
                    </span>
                    <span className="comments">
                      <MessageSquare size={14} />
                      {issue.comments}
                    </span>
                    <ScoreRing n={score(issue, skills, profile)} />
                    {compact && <ChevronRight className="entry-chevron" size={16} />}
                  </button>
                  <SaveButton saved={!!notes[id]?.saved} onClick={() => save(issue)} />
                </div>
                {compact && current && children}
              </Fragment>
            )
          })}
        </div>
        <footer className="pagination">
          <span>
            第 {page * pageSize + 1}–{page * pageSize + rows.length} 条，共 {items.length} 条
          </span>
          <button className="icon" aria-label="上一页" disabled={!page} onClick={() => go(page - 1)}>
            <ChevronLeft />
          </button>
          {Array.from({ length: pages }, (_, n) =>
            Math.abs(n - page) <= 1 || n === pages - 1 || n === 0 ? (
              <button key={n} aria-current={n === page ? 'page' : undefined} onClick={() => go(n)}>
                {n + 1}
              </button>
            ) : Math.abs(n - page) === 2 ? (
              <span key={n}>…</span>
            ) : null,
          )}
          <button
            className="icon"
            aria-label="下一页"
            disabled={page >= pages - 1}
            onClick={() => go(page + 1)}
          >
            <ChevronRight />
          </button>
        </footer>
      </section>
      {!compact && children}
    </>
  )
}

export function Empty({
  title,
  text,
  action,
  onClick,
}: {
  title: string
  text: string
  action: string
  onClick: () => void
}) {
  return (
    <div className="card empty">
      <SearchX size={30} />
      <h2>{title}</h2>
      <p>{text}</p>
      <button className="btn" onClick={onClick}>
        {action}
      </button>
    </div>
  )
}

export function SourceLink({ issue }: { issue: Issue }) {
  return issue.url ? (
    <a href={issue.url} className="source-link" target="_blank" rel="noreferrer">
      <Github size={16} /> GitHub 原文 ↗
    </a>
  ) : (
    <span className="demo-mark">演示数据</span>
  )
}

export function IssueDetail({
  profile,
  inProgress,
  issue,
  skills,
  review,
  opening,
  resume,
  drafts,
}: {
  profile: MatchProfile
  inProgress: boolean
  issue: Issue
  skills: string[]
  review: () => void
  opening: boolean
  resume?: number
  drafts: boolean
}) {
  const parts = scoreParts(issue, skills, profile)
  const prs = prStatus(issue)
  return (
    <article className="card detail" aria-label="Issue 详情">
      <div className="detail-caption">
        <span className={'status ' + category(issue)}>
          {issue.pending && !issue.assignees.length ? '待核实' : statuses[category(issue)]}
        </span>
        <SourceLink issue={issue} />
      </div>
      <h2 title={issue.title}>{issue.title}</h2>
      <div className="issue-stamp" id="issue-selection">
        #{issue.number} · {issue.comments} 条评论 · 更新于 {dateText(issue.updatedAt)}
      </div>
      <Repository issue={issue} />
      <p className="summary">{excerpt(issue)}</p>
      <div className="analysis">
        <div className="section-heading">
          <Sparkles size={18} />
          <h3>推荐依据</h3>
          <span className="total">
            <b>{score(issue, skills, profile)}</b> / 100
          </span>
        </div>
        <div className="meter">
          {parts.map(
            (p, k) =>
              p.points > 0 && <span key={k} className={'part' + k} style={{ width: p.points + '%' }} />,
          )}
        </div>
        <ul>
          {parts.map((p, k) => (
            <li key={k} title={p.hint}>
              <i className={'part' + k} />
              <span>{p.label}</span>
              <strong>+{p.points}</strong>
            </li>
          ))}
        </ul>
      </div>
      <div className="work-check">
        <h3>重复工作检查</h3>
        <div>
          <UserRound />
          负责人
          <strong>
            {issue.assignees.length ? <CircleDashed /> : <CheckCircle2 />}
            {assignees(issue)}
          </strong>
        </div>
        <div>
          <GitPullRequest />
          关联 PR
          <strong>
            {prs === 'clear' ? <CheckCircle2 /> : prs === 'linked' ? <CircleDashed /> : <CircleHelp />}
            {pullRequests(issue)}
          </strong>
        </div>
      </div>
      <button className="btn primary wide" disabled={opening} onClick={review} aria-describedby="issue-selection">
        {opening
          ? '正在核实 GitHub 记录…'
          : inProgress && !drafts
            ? '继续处理 · ' + stages[resume ?? 0]
            : issue.pending
              ? <>核实并进入工作区 <span aria-hidden="true">#{issue.number}</span></>
              : drafts
                ? '继续编辑草稿'
                : resume
                  ? '继续 · ' + stages[resume]
                  : '进入贡献工作区'}
        <ArrowRight />
      </button>
    </article>
  )
}
