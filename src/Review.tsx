import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  FilePenLine,
  Layers,
  Link2,
  LockKeyhole,
  PencilLine,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react'
import { assignees, pullRequests, repoName, type Note } from './model'
import { draftText, prStatus, pullLabel } from './recommend'
import type { Issue, PullReference } from './types'

import { IssueStory } from './IssueStory'
import { Repository } from './Repository'
import { evidenceNotice, type StatusListener } from './workflow'

const headings = ['Issue 原文', '负责人和关联 PR', '近期讨论']
function PRLink({ pr, issue }: { pr: PullReference; issue: Issue }) {
  return (
    <p>
      <a href={pr.url || undefined} target="_blank" rel="noreferrer">
        {pullLabel(issue, pr)} · {pr.title} {pr.url && <ArrowUpRight size={14} />}
      </a>{' '}
      ({pr.state}){pr.reference && ' · 引用 “' + pr.reference + '”'}
    </p>
  )
}

function RelatedPulls({ issue }: { issue: Issue }) {
  const [expanded, expand] = useState(false)
  const [term, setTerm] = useState('')
  const pulls = 'https://github.com/' + issue.repo + '/pulls?'
  const query = (text: string) => pulls + new URLSearchParams({ q: 'is:pr ' + text })
  const words = term.match(/[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu)?.map((word) => '"' + word + '"').join(' ')
  return (
    <div className="related-pulls">
      <a href={query(issue.number + ' in:title,body,comments')} target="_blank" rel="noreferrer">
        查找引用 #{issue.number} 的 PR <ArrowUpRight size={13} />
      </a>
      <button className="text-btn" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        按关键词查找 <ChevronDown size={14} />
      </button>
      {expanded && (
        <div className="input">
          <input aria-label="相关 PR 关键词" placeholder="模块名或错误信息" maxLength={80}
            value={term} onChange={(e) => setTerm(e.target.value)} />
          {words && <a href={query('is:open ' + words + ' in:title,body')} target="_blank" rel="noreferrer">
            搜索开放 PR <ArrowUpRight size={13} />
          </a>}
        </div>
      )}
    </div>
  )
}

function Evidence({ issue, n }: { issue: Issue; n: number }) {
  if (n === 0) {
    if (issue.demo) return <p>{issue.body}</p>
    return (
      <div className="review-original">
        <span>{issue.pending ? '核实后再确认需求范围。' : '核对问题范围、预期结果和验收条件。'}</span>
        <button className="text-btn" onClick={() => document.getElementById('original')?.scrollIntoView()}>
          查看原文
        </button>
      </div>
    )
  }
  if (n === 1) {
    const check = issue.prCheck
    const limited = (source: string) => (source === 'limited' ? '超出检查上限' : '读取失败')
    return (
      <>
        <p>负责人 · {assignees(issue)}</p>
        {prStatus(issue) === 'linked' && <p>已有相关工作，请先核对改动范围与评审状态。</p>}
        {prStatus(issue) === 'external' && <p>已发现的引用来自其他仓库，请单独核实本仓库的进展。</p>}
        {issue.prs?.map((pr) => (
          <PRLink key={pr.url || pr.number} pr={pr} issue={issue} />
        ))}
        {!!issue.possiblePrs?.length && <p>仅标题相似，尚未确认关联</p>}
        {issue.possiblePrs?.map((pr) => (
          <PRLink key={pr.url} pr={pr} issue={issue} />
        ))}
        {prStatus(issue) === 'clear' && (
          <p>
            {issue.demo
              ? '演示记录中没有关联 PR。'
              : '时间线和开放 PR 中暂未发现直接引用，认领前请再次确认。'}
          </p>
        )}
        {!issue.demo && !check && <p>尚未交叉核实开放 PR，请刷新证据。</p>}
        {check && check.timeline !== 'complete' && (
          <p>Issue 时间线{limited(check.timeline)}，请到 GitHub 核实。</p>
        )}
        {check && check.open !== 'complete' && <p>开放 PR 列表{limited(check.open)}，请到 GitHub 核实。</p>}
        {!issue.demo && <RelatedPulls key={issue.url} issue={issue} />}
      </>
    )
  }
  if (!issue.discussion) return <p>无法核实近期讨论，请在 GitHub 查看最新留言。</p>
  if (!issue.discussion.length) return <p>当前没有公开留言。</p>
  return issue.discussion.map((comment, i) => (
    <div className="comment" key={i}>
      <a href={comment.url || undefined} target="_blank" rel="noreferrer">
        @{comment.author} {comment.url && <ArrowUpRight size={14} />}
      </a>
      <p>{comment.body}</p>
    </div>
  ))
}

export function Review({
  issue,
  note,
  update,
  back,
  toast,
  refresh,
  refreshing,
  evidenceFailure,
  onStatus,
}: {
  issue: Issue
  note?: Note
  update: (patch: Partial<Note>) => void
  back: () => void
  toast: (message: string) => void
  refresh?: () => void
  refreshing?: boolean
  evidenceFailure?: string
  onStatus: StatusListener
}) {
  const [source, setSource] = useState(0)
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const notice = evidenceNotice(issue, note?.work ?? {})
  const checks = notice ? [] : note?.verified || []
  const original = notice ? '' : draftText(issue)
  const value = note?.draft ?? original
  const summaries = [
    repoName(issue) + ' #' + issue.number,
    assignees(issue) + ' · ' + (issue.prs?.length ? pullRequests(issue) : '关联 PR ' + pullRequests(issue)),
    issue.discussion
      ? issue.comments
        ? `已读取最近 ${issue.discussion.length} 条留言`
        : '暂无留言'
      : '未能核实',
  ]
  useEffect(() => () => window.clearTimeout(timer.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setEditing(true)
      toast('未获得剪贴板权限，请在编辑框中手动复制。')
    }
  }

  return (
    <div className="review-grid story-layout">
      <IssueStory issue={issue} work={note?.work} refresh={refresh} refreshing={refreshing} onStatus={onStatus} />
      <div className="story-side">
        <Repository full issue={issue} />
        <section className="card evidence">
          <header>
            <Layers />
            <h2>证据来源</h2>
            {!issue.demo && refresh && (
              <button className="text-btn" onClick={refresh} disabled={refreshing}>
                <RefreshCw size={15} />
                {refreshing ? '核实中…' : '刷新证据'}
              </button>
            )}
            <span className="progress">已核对 {checks.length} / 3</span>
          </header>
          {notice && <p role="alert" className="pr-alert">{notice} {evidenceFailure}</p>}
          <div className="evidence-list">
            {headings.map((s, i) => (
              <section key={s} className={source === i ? 'expanded' : ''}>
                <button
                  className="disclosure"
                  aria-expanded={source === i}
                  onClick={() => setSource(source === i ? -1 : i)}
                >
                  <span className="number">0{i + 1}</span>
                  <span>
                    {s}
                    <small>{summaries[i]}</small>
                  </span>
                  {checks.includes(i) && <Check className="verified" />}
                  <ChevronDown />
                </button>
                {source === i && (
                  <>
                    <div className="read-source">
                      <Evidence issue={issue} n={i} />
                    </div>
                    <label className="check">
                      <input
                        type="checkbox"
                        disabled={!!notice || refreshing}
                        checked={checks.includes(i)}
                        onChange={(e) =>
                          update({
                            verified: e.target.checked ? [...checks, i] : checks.filter((k) => k !== i),
                          })
                        }
                      />
                      我已核对 {s}
                    </label>
                  </>
                )}
              </section>
            ))}
          </div>
        </section>
        <section id="draft" className="card draft">
          <header>
            <FilePenLine />
            <h2>英文草稿</h2>
            <span className="review-state">{checks.length === 3 ? '证据已核对' : '待人工核对'}</span>
            <button className="text-btn" onClick={() => setEditing(!editing)}>
              {editing ? <Check /> : <PencilLine />}
              {editing ? '完成' : '编辑'}
            </button>
          </header>
          {editing ? (
            <textarea
              lang="en"
              aria-label="编辑英文草稿"
              autoFocus
              value={value}
              onChange={(e) => {
                setCopied(false)
                update({ draft: e.target.value })
              }}
            />
          ) : (
            <div className="draft-body" lang="en">
              {notice && !value ? <p>{notice}</p> : value === original ? (
                value.split('\n\n').map((p, i) => (
                  <p key={i}>
                    <span className={source === 0 && i === 1 ? 'marked' : ''}>{p}</span>
                    {i === 1 && (
                      <button
                        className="number"
                        aria-label="查看引用的 Issue"
                        onClick={() => {
                          setSource(0)
                          document.getElementById('original')?.scrollIntoView()
                        }}
                      >
                        01
                      </button>
                    )}
                  </p>
                ))
              ) : (
                <p>{value || '草稿为空，请点击编辑。'}</p>
              )}
            </div>
          )}
          <div className="draft-tools">
            <button
              className="text-btn"
              onClick={() => {
                setSource(0)
                document.getElementById('original')?.scrollIntoView()
              }}
            >
              <Link2 />
              参考原文 #{issue.number}
            </button>
            {note?.draft === undefined ? (
              <button
                className="text-btn"
                  disabled={!value.trim()}
                onClick={() => {
                  update({ draft: value })
                  toast('已加入草稿箱')
                }}
              >
                <Save />
                保存草稿
              </button>
            ) : confirm ? (
              <>
                <button className="text-btn" onClick={() => setConfirm(false)}>
                  取消
                </button>
                <button
                  className="text-btn danger"
                  onClick={() => {
                    update({ draft: undefined })
                    setConfirm(false)
                    setEditing(false)
                    back()
                    toast('已移除草稿')
                  }}
                >
                  确认移除
                </button>
              </>
            ) : (
              <>
                <small>已存入草稿箱</small>
                <button className="icon" aria-label="移除草稿" onClick={() => setConfirm(true)}>
                  <Trash2 />
                </button>
              </>
            )}
          </div>
          <footer>
            <span>
              <LockKeyhole />
              仅复制文本，不会发布到 GitHub
            </span>
            <button className="btn primary" onClick={copy} disabled={!!notice || !value.trim()}>
              {copied ? <Check /> : <Copy />}
              {copied ? '已复制' : '复制草稿'}
            </button>
          </footer>
        </section>
      </div>
    </div>
  )
}
