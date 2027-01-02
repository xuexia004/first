import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, ClipboardCheck, Copy, GitPullRequest, RefreshCw, RotateCcw } from 'lucide-react'
import { changeTracking, evidenceNotice, generatePR, prReminder, staleTracking, states, type StageProps, type Tracked, type PRWork } from './workflow'
import { Feedback } from './FeedbackPanel'
import { statusOnly, type Feedback as FeedbackData } from './feedback'
import { rememberFeedback, requestPR } from './feedbackStore'
import { reviewDraft } from './prDraft'
import { Select } from './SelectMenu'
import { ForkBranch } from './ForkBranch'
import { ForkCleanup } from './ForkCleanup'
import { PRChinese } from './PRChinese'
import { issueId } from './model'
import type { ActiveSession } from './cloudSync'

function prNumber(value: string, repo: string) {
  const text = value.trim()
  const url = text.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?(?:[?#].*)?$/i)
  const number =
    url && url[1].toLowerCase() === repo.toLowerCase()
      ? Number(url[2])
      : Number(text.match(/^#?(\d+)$/)?.[1])
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

function validBranch(branch: string) {
  return (
    !!branch &&
    !branch.startsWith('-') &&
    !branch.endsWith('.') &&
    branch !== 'HEAD' &&
    !/[\s~^:?*\[\\]|\.\.|@\{/.test(branch) &&
    branch.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}

function compareUrl(
  repo: string,
  base: string,
  fork: string,
  head: string,
  title: string,
  body: string,
) {
  const path = (branch: string) => branch.split('/').map(encodeURIComponent).join('/')
  const url = new URL(`https://github.com/${repo}/compare/${path(base)}...${fork}:${path(head)}`)
  url.search = new URLSearchParams({ expand: '1', title, body }).toString()
  // Long descriptions can exceed request-line limits. Keep the comparison
  // usable and let the user paste the full text without truncating evidence.
  if (url.href.length > 7500) url.searchParams.delete('body')
  return url
}

export function PullRequest(props: StageProps & {
  cleanupSession?: ActiveSession
  recheck: (mode: 'auto' | 'preflight') => Promise<boolean>
  refreshing: boolean
  reviewIssue?: () => void
}) {
  const { issue, work, update, toast, ready } = props
  const pr = work.pr ?? {}
  const generated = generatePR(issue, work)
  const title = pr.title ?? generated.title
  const { body, refreshed, conflict, inconsistent } = reviewDraft(work, generated)
  const previousBody = conflict ? pr.body : pr.previousBody
  const notice = evidenceNotice(issue, work)
  const needsEnglish = generated.needsEnglish && body === generated.body
  const reviewBlocked = props.stale || !!notice || conflict || inconsistent || needsEnglish
  const reminder = !notice && prReminder(issue)
  const owner = pr.fork ?? props.cleanupSession?.user.login ?? ''
  const fork = owner.trim()
  const head = pr.head ?? `contrib/issue-${issue.number}`
  const base = work.branch ?? ''
  const { tracked } = pr
  const destination = JSON.stringify([issue.repo, fork, head, base, work.ref, work.runVersion])
  const [existing, setExisting] = useState('')
  const [approved, setApproved] = useState(false)
  const [checking, setChecking] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [request, setRequest] = useState<number | null>(null)
  const lastAttempt = useRef<{ number: number; at: number } | null>(null)

  const onEnter = useEffectEvent(() => {
    if (!issue.demo && !tracked && !props.stale && !props.refreshing && !notice) void props.recheck('auto')
  })
  useEffect(() => { onEnter() }, [issue.repo, issue.number, tracked?.number])

  // Approval belongs to one visit, one set of evidence and one destination.
  useEffect(() => {
    setApproved(false)
  }, [
    ready,
    issue.repo,
    issue.number,
    issue.updatedAt,
    generated.body,
    reviewBlocked,
    work.runVersion,
    work.check?.patch,
    title,
    body,
    fork,
    head,
    base,
  ])

  function save(patch: Partial<PRWork>) {
    update({ pr: { ...pr, ...patch } })
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast('已复制 PR ' + label)
    } catch {
      toast('请选中' + label + '并手动复制。')
    }
  }

  // A response must merge with the latest edits, including notes typed while waiting.
  const accept = useEffectEvent((result: Tracked & { feedback?: FeedbackData }, at: number, original?: number) => {
    if (props.stale || tracked?.number !== original) return
    const data = statusOnly(result)
    if (staleTracking(tracked, data)) {
      setError('GitHub 返回旧状态，保留上次记录。')
      return
    }
    if (result.feedback) void rememberFeedback(issue, data.number, result.feedback, at)
    else setError('已核实 PR 状态，暂时无法核实回复与评审。')
    const changed = !tracked || tracked.state !== data.state || tracked.comments !== data.comments
      || tracked.updatedAt !== data.updatedAt || tracked.title !== data.title
    if (changed) save(changeTracking(pr, data))
    setInput('')
    if (changed) toast(tracked ? 'PR 状态已更新' : '已关联 PR #' + data.number)
  })

  const refresh = useEffectEvent(() => {
    if (!tracked || document.hidden || props.stale || request !== null) return
    const last = lastAttempt.current
    if (last?.number === tracked.number && Date.now() - last.at < 300000) return
    setError('')
    setRequest(tracked.number)
  })
  useEffect(() => {
    if (issue.demo || !tracked) return
    refresh()
    const timer = tracked.state === 'merged' ? undefined : window.setInterval(() => refresh(), 30000)
    const onVisible = () => refresh()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [issue.demo, tracked?.number, tracked?.state])

  useEffect(() => {
    if (request === null || issue.demo) return
    const requestedNumber = request
    const at = Date.now()
    lastAttempt.current = { number: request, at }
    const original = tracked?.number
    const controller = new AbortController()
    async function lookup() {
      try {
        const data = await requestPR(issue, requestedNumber, controller.signal)
        if (!controller.signal.aborted) accept(data, at, original)
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error && ['Error', 'RateLimitError'].includes(err.name)
          ? err.message : '无法读取 PR，保留上次记录，请稍后重试。')
      } finally {
        if (!controller.signal.aborted) setRequest(null)
      }
    }
    void lookup()
    return () => controller.abort()
  }, [request, issue.demo, issue.repo, issue.number])

  const contentReady = ready && !reviewBlocked && !!title.trim() && !!body.trim()
  const validFork = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(fork) && !fork.includes('--')
  const compare =
    contentReady && !issue.demo && validFork && validBranch(head) && validBranch(base)
      ? compareUrl(issue.repo, base, fork, head, title, body)
      : null
  const prefill = approved && !tracked && existing !== destination ? compare?.href : undefined
  const pendingTab = useRef<Window | null>(null)
  useLayoutEffect(() => () => {
    // Cancel a pending handoff if the user edits the draft or leaves this step.
    pendingTab.current?.close()
    pendingTab.current = null
  }, [prefill, destination, body])

  async function openCompare() {
    if (!prefill || checking) return
    // Reserve a tab during the user gesture. Keep the draft out of its URL
    // until a fresh check has succeeded for this exact revision.
    const tab = window.open('about:blank', '_blank')
    if (!tab) return toast('请允许本站打开新标签页后重试。')
    tab.opener = null
    tab.document.title = '正在核对关联 PR'
    tab.document.body.textContent = '正在核对 Issue 和关联 PR…'
    pendingTab.current = tab
    setChecking(true)
    try {
      if (!await props.recheck('preflight') || pendingTab.current !== tab || tab.closed) return
      const link = tab.document.createElement('a')
      link.rel = 'noreferrer'
      link.href = prefill
      link.click()
      pendingTab.current = null
    } finally {
      if (pendingTab.current === tab) {
        pendingTab.current = null
        tab.close()
      }
      setChecking(false)
    }
  }
  const changed = title !== generated.title || body !== generated.body || conflict

  return (
    <div className="pr-layout">
      <section className="card pr-editor">
        <div className="pr-heading">
          <GitPullRequest />
          <h2>PR 草稿</h2>
          <span>
            {issue.demo ? '模拟演练' : tracked
              ? `已关联 #${tracked.number} · ${states[tracked.state]}`
              : '未关联 PR'}
          </span>
        </div>
        <div className="pr-pad">
          {work.graph?.guide?.caution && (
            <p className="pr-alert">{work.graph.guide.caution}{' '}
              <a target="_blank" rel="noreferrer" href={work.graph.guide.url + '#L' + work.graph.guide.line}>贡献指南</a>
            </p>
          )}
          <div className="pr-line">
            <label htmlFor="pr-title">英文标题</label>
            <button
              className="text-btn"
              disabled={props.stale || !title.trim()}
              onClick={() => copy(title, '标题')}
            >
              <Copy size={15} />
              复制标题
            </button>
          </div>
          <input
            id="pr-title"
            lang="en"
            value={title}
            onChange={(e) => save({ title: e.target.value })}
          />
          <div className="pr-line">
            <label htmlFor="pr-body">说明与验证记录</label>
            <button
              className="text-btn"
              disabled={reviewBlocked || !body.trim()}
              onClick={() => copy(body, '正文')}
            >
              <Copy size={15} />
              复制正文
            </button>
          </div>
          {needsEnglish && !conflict && (
            <p className="pr-alert">中文修改摘要尚未写入英文稿。请生成中英草稿，或手动补充英文说明。</p>
          )}
          {conflict ? (
            <div role="alert">
              <p className="pr-alert">
                旧稿的验证记录已变更或无法核实。下方显示最新草稿，确认后可从旧稿手动补入说明。
              </p>
              <button
                className="btn"
                onClick={() => save({ previousBody, body: undefined, bodyBasis: undefined, localReview: undefined })}
              >
                采用最新草稿并保留旧稿
              </button>
            </div>
          ) : inconsistent ? (
            <p role="alert" className="pr-alert">
              正文的验证结论与当前记录不符。请修正 Reported result，或重新生成草稿。
            </p>
          ) : refreshed ? (
            <>
              <p role="status" className="pr-alert">
                已同步最新验证，保留手写说明。请重新审阅。
              </p>
              {pr.bodyBasis && pr.bodyBasis.verification !== generated.basis.verification && (
                <details>
                  <summary>对照新旧验证记录</summary>
                  <p>上次编辑时</p>
                  <pre className="log">{pr.bodyBasis.verification}</pre>
                  <p>最新记录</p>
                  <pre className="log">{generated.basis.verification}</pre>
                </details>
              )}
            </>
          ) : null}
          {previousBody && (
            <details>
              <summary>上次草稿 · 仅本地备查</summary>
              <p className="pr-alert">原稿可能含历史验证或私有日志，请仅摘取可公开的内容。</p>
              <pre className="log">{previousBody}</pre>
            </details>
          )}
          <textarea
            id="pr-body"
            lang="en"
            value={body}
            readOnly={conflict}
            onChange={(e) => save({ body: e.target.value, bodyBasis: generated.basis })}
          />
          <div className="pr-line pr-actions">
            {confirm ? (
              <>
                <span>用当前记录替换标题和正文？</span>
                <button className="text-btn" onClick={() => setConfirm(false)}>
                  取消
                </button>
                <button
                  className="text-btn"
                  onClick={() => {
                    setConfirm(false)
                    save({
                      title: undefined,
                      body: undefined,
                      bodyBasis: undefined,
                      localReview: undefined,
                      previousBody: pr.body ?? pr.previousBody,
                    })
                  }}
                >
                  确认替换
                </button>
              </>
            ) : (
              <>
                <span>
                  {changed ? '请核对手写内容和最新验证结果。' : '草稿随当前改动和验证记录更新。'}
                </span>
                <button className="text-btn" disabled={!changed} onClick={() => setConfirm(true)}>
                  <RotateCcw size={15} />
                  重新生成
                </button>
              </>
            )}
          </div>
          <PRChinese issue={issue} work={work} title={title} body={body}
            blocked={!!props.stale || !!notice || conflict || inconsistent} save={save} />
        </div>
      </section>

      <div className="pr-side">
        {(!tracked || issue.demo) && <section className="card">
          <div className="pr-heading">
            <ClipboardCheck />
            <h2>提交前审核</h2>
            <span>
              {props.refreshing ? '正在复查' : props.reviewIssue ? '待核对 Issue'
                : ready ? (work.outcome === 'skip' ? '已记录跳过原因' : '已完成前序验证') : '待完成验证'}
            </span>
          </div>
          <div className="pr-pad">
            {issue.demo ? (
              <p>演示数据仅用于本地模拟，不会连接 GitHub 或发布 PR。</p>
            ) : (
              <>
                {props.refreshing ? <p role="status">正在核对 Issue 和关联 PR…</p>
                  : reminder && <p className="pr-alert">{reminder}</p>}
                <p>
                  <a href={`https://github.com/${issue.repo}/fork`} target="_blank" rel="noreferrer">创建个人 Fork ↗</a>，推送后核对来源分支。目标为{' '}
                  <strong>
                    {issue.repo} · {base || '待确认分支'}
                  </strong>
                  。
                </p>
                <div className="pr-refs">
                  <label>
                    Fork 用户名
                    <input
                      placeholder="GitHub 用户名"
                      autoComplete="off"
                      value={owner}
                      onChange={(e) => save({ fork: e.target.value })}
                    />
                  </label>
                  <label>
                    已推送的分支
                    <input
                      spellCheck={false}
                      value={head}
                      onChange={(e) => save({ head: e.target.value })}
                    />
                  </label>
                </div>
                {((fork && !validFork) || !validBranch(head)) && (
                  <p className="pr-alert">请检查 Fork 用户名和分支名。</p>
                )}
                {validFork && validBranch(head) && base && <ForkBranch
                  key={destination} onMatch={found => { setExisting(found ? destination : ''); setApproved(false) }}
                  issue={issue} work={work} fork={fork} head={head} ready={ready && !reviewBlocked}
                  associate={number => { if (!request && !props.stale) setRequest(number) }} toast={toast} />}
                {compare && !compare.searchParams.has('body') && (
                  <p className="pr-alert">正文较长，链接仅预填标题。请复制正文，打开 GitHub 后粘贴。</p>
                )}
              </>
            )}
            {!issue.demo && !work.publicVerification?.trim() && (
              <p className="pr-hint">
                {work.outcome === 'skip'
                  ? '请在正文中补充可公开的跳过原因。'
                  : '请在正文中补充可公开的验证步骤。'}
                原始命令和日志不会自动附带。
              </p>
            )}
            <label className="check">
              <input
                type="checkbox"
                disabled={!contentReady || existing === destination}
                checked={approved && contentReady}
                onChange={(e) => setApproved(e.target.checked)}
              />
              我已审阅改动、验证结果和 PR 内容
            </label>
            {!contentReady && !props.refreshing && (
              <p className="pr-alert">
                {props.stale
                  ? '另一标签页已更新此任务，请先载入最新版本。'
                  : props.reviewIssue
                    ? <button className="text-btn" onClick={props.reviewIssue}>返回核对 Issue 和关联 PR</button>
                  : !ready
                    ? '请先完成前面的核对与验证。'
                    : reviewBlocked
                      ? '请先处理正文和最新验证记录的差异。'
                      : '请填写标题与正文。'}
              </p>
            )}
            {issue.demo ? (
              <button
                className="btn primary wide"
                disabled={!contentReady || !approved || !!tracked}
                onClick={() => {
                  save({
                    tracked: {
                      number: issue.number + 1000,
                      title,
                      url: '',
                      state: 'open',
                      updatedAt: new Date().toISOString(),
                      comments: 0,
                    },
                  })
                  toast('已创建演示记录，未发布到 GitHub。')
                }}
              >
                {tracked ? '已模拟提交 · 未发布' : '模拟提交 PR'}
              </button>
            ) : (
              <>
                {existing === destination ? <p className="pr-alert">此分支已有相同提交的 PR，请直接关联。</p> : (
                  <button className="btn primary wide" disabled={!prefill || checking} onClick={openCompare}>
                    {checking ? '正在复查关联 PR…' : '前往 GitHub 预填 PR'} <ArrowUpRight />
                  </button>
                )}
                <p className="pr-hint">
                  标题和正文将写入 GitHub 链接，请移除敏感内容。发布需在 GitHub 确认。
                </p>
              </>
            )}
          </div>
        </section>}

        <section className="card pr-track">
          <div className="pr-heading">
            <RefreshCw />
            <h2>跟进 PR</h2>
            {tracked && (
              <span className={'pr-status pr-' + tracked.state}>
                {issue.demo && '模拟 · '}
                {states[tracked.state]}
              </span>
            )}
          </div>
          <div className="pr-pad">
            {tracked ? (
              <>
                <div className="pr-record">
                  {issue.demo ? (
                    <strong>
                      演示 #{tracked.number} · {tracked.title}
                    </strong>
                  ) : (
                    <a href={tracked.url} target="_blank" rel="noreferrer">
                      #{tracked.number} · {tracked.title} <ArrowUpRight size={15} />
                    </a>
                  )}
                  <p>
                    {tracked.comments} 条评论 · 更新于{' '}
                    {new Date(tracked.updatedAt).toLocaleString('zh-CN')}
                  </p>
                  {!issue.demo && tracked.state !== 'merged' && <p>页面可见时每 5 分钟更新</p>}
                </div>
                <div className="pr-line">
                  {issue.demo ? (
                    <Select
                      variant="inline"
                      label="模拟 PR 状态"
                      value={tracked.state}
                      onChange={(state) =>
                        save({
                          tracked: {
                            ...tracked,
                            state: state as Tracked['state'],
                            updatedAt: new Date().toISOString(),
                          },
                        })
                      }
                      options={Object.entries(states).map(([key, name]) => [key, '模拟 · ' + name])}
                    />
                  ) : (
                    <button
                      className="text-btn"
                      disabled={!!request}
                      onClick={() => {
                        setError('')
                        setRequest(tracked.number)
                      }}
                    >
                      <RefreshCw size={15} />
                      {request ? '更新中…' : '刷新状态'}
                    </button>
                  )}
                  <button
                    className="text-btn"
                    disabled={!!request}
                    onClick={() => {
                      setError('')
                      setApproved(false)
                      lastAttempt.current = null
                      save(issue.demo ? { tracked: undefined } : changeTracking(pr))
                      toast('已解除关联，保留跟进备忘。')
                    }}
                  >
                    {issue.demo ? '重置模拟' : '解除关联'}
                  </button>
                </div>
                {!issue.demo && <Feedback key={tracked.number} issue={issue} pr={tracked.number} busy={!!request} />}
                {!issue.demo && props.cleanupSession && (
                  <ForkCleanup key={tracked.number} session={props.cleanupSession} task={issueId(issue)}
                    number={tracked.number} open={tracked.state === 'open' || tracked.state === 'draft'} />
                )}
              </>
            ) : issue.demo ? (
              <p>模拟提交后，可在这里切换评审和合并状态。</p>
            ) : (
              <>
                <p>已在 GitHub 提交？关联当前仓库的 PR，查看最新状态。</p>
                <form
                  className="pr-lookup"
                  onSubmit={(e) => {
                    e.preventDefault()
                    const n = prNumber(input, issue.repo)
                    if (!n) return setError('请输入当前仓库的 PR 链接或正整数编号。')
                    setError('')
                    setRequest(n)
                  }}
                >
                  <input
                    aria-label="PR 链接或编号"
                    placeholder="PR 链接或编号，例如 #123"
                    value={input}
                    disabled={!!request}
                    onChange={(e) => {
                      setInput(e.target.value)
                      setError('')
                    }}
                  />
                  <button className="btn" disabled={!input.trim() || !!request}>
                    {request ? '查询中…' : '关联 PR'}
                  </button>
                </form>
              </>
            )}
            {error && (
              <p role="alert" className="pr-alert">
                {error}
              </p>
            )}
            <label className="pr-memo">
              维护者反馈与跟进备忘
              <textarea
                placeholder="记录修改意见和下一步，请勿填写敏感信息"
                value={pr.memo ?? ''}
                onChange={(e) => save({ memo: e.target.value })}
              />
            </label>
            {!!pr.memoHistory?.length && (
              <details>
                <summary>其他 PR 的备忘（{pr.memoHistory.length}）</summary>
                {pr.memoHistory.map(({ number, memo }) => (
                  <div key={number}>
                    <strong>PR #{number}</strong>
                    <pre className="log">{memo}</pre>
                  </div>
                ))}
              </details>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
