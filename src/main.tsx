import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Bookmark,
  CheckCircle2,
  Compass,
  FilePenLine,
  GitPullRequest,
  Github,
  Sparkles,
  MessagesSquare,
  ScanLine,
  Route,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { Dialog, FilterDialog, Preferences, ScanDialog } from './Controls'
import { Empty, IssueDetail, IssueList, pageSize } from './IssueList'
import { Records, Workspace } from './Workspace'
import { NoteConflict, useNotes } from './NoteSync'
import { initialNotes, sameIssue } from './notes'
import { demoIssues } from './demo'
import { category } from './recommend'
import {
  defaultFilters,
  filterIssues,
  issueId,
  score,
  setLocalAccount,
  statuses,
  statusKeys,
  useLocal,
  type Note,
  type Scan,
  type Status,
  type View,
} from './model'
import type { Issue } from './types'
import '@fontsource-variable/dm-sans'
import '@fontsource-variable/newsreader'
import { GitHubSearch } from './GitHubSearch'
import { api } from './workflow'
import type { SearchResult } from './search'
import './style.css'
import './agent.css'
import './account.css'
import { Account } from './Account'
import { identity, type Identity } from './session'
import { useAccountData } from './accountData'

const showcase = import.meta.env.MODE === 'showcase'
const AgentPanel = lazy(() => import('./AgentPanel'))

const views = [
  ['discover', Compass, '发现 Issue'],
  ['saved', Bookmark, '我的收藏'],
  ['drafts', FilePenLine, '草稿箱'],
  ['records', Route, '贡献记录'],
] as const
const icons = { investigate: CheckCircle2, discuss: MessagesSquare, active: GitPullRequest }

function App({ initial, account }: { account: Identity; initial: Awaited<ReturnType<typeof initialNotes>> }) {
  const [last, setLast, scanError] = useLocal<Scan | null>('last', null)
  const [demo, setDemo] = useLocal('demo', true)
  const [view, setView] = useState<View>('discover')
  const [tab, setTab] = useState<Status>(() => {
    if (!showcase && !demo && last)
      return statusKeys.find((s) => last.issues.some((i) => category(i) === s)) ?? 'investigate'
    return 'investigate'
  })
  const [query, setQuery] = useState('')
  const [repo, setRepo] = useState('')
  const [filters, setFilters] = useState(defaultFilters)
  const [sort, setSort] = useState('rank')
  const [currentPage, setPage] = useState(0)
  const [selected, setSelected] = useState('')
  const [modal, setModal] = useState<'search' | 'scan' | 'preferences' | 'filters' | 'tour' | null>(null)
  const [agentOpen, setAgentOpen] = useState(false)
  const [opening, setOpening] = useState('')
  const pending = useRef<AbortController | null>(null)
  const [notice, setNotice] = useState('')
  const data = useAccountData(account.session)
  const sync = useNotes(initial, account.session, data.onRecords, data.sharing)
  useEffect(() => { if (account.message) toast(account.message) }, [account.message])
  const { notes, update: setNotes, failed: noteError, conflict } = sync
  const { skills, saveSkills: setSkills, failed: skillError } = data
  const routeIssue = useCallback(() => {
    if (!location.hash.startsWith('#review/')) return null
    const candidates = [
      ...demoIssues,
      ...Object.values(notes).map((n) => n.issue),
      ...(last?.issues ?? []),
    ]
    return candidates.find((i) => '#review/' + encodeURIComponent(issueId(i)) === location.hash) ?? null
  }, [last, notes])
  const [selectedReview, setReview] = useState(routeIssue)
  const review = selectedReview && (notes[issueId(selectedReview)]?.issue ?? selectedReview)
  const timer = useRef<number | undefined>(undefined)
  const discover = view === 'discover'
  const scan = showcase || demo ? null : last
  const allIssues = scan?.issues ?? demoIssues
  const collection = discover
    ? allIssues
    : Object.values(notes)
        .filter((n) => (view === 'saved' ? n.saved : n.draft !== undefined))
        .map((n) => n.issue)
  const repos = Array.from(new Map(collection.map((i) => [i.repo, i])).values())
  const matches = filterIssues(collection, query, repo, filters)
  const ranked = matches
    .filter((i) => !discover || category(i) === tab)
    .sort((a, b) =>
      sort === 'recent'
        ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
        : sort === 'comments'
          ? b.comments - a.comments
          : score(b, skills) - score(a, skills),
    )
  const page = Math.max(0, Math.min(currentPage, Math.ceil(ranked.length / pageSize) - 1))
  const issue =
    ranked.slice(page * pageSize, (page + 1) * pageSize).find((i) => issueId(i) === selected) ||
    ranked[page * pageSize]
  const focus = review ?? (view === 'records' ? undefined : issue)
  const activeFilters = Object.values(filters).filter(Boolean).length

  useEffect(() => {
    document.title =
      (review ? '贡献工作区' : views.find(([key]) => view === key)?.[2]) + ' · ContribLens'
  }, [view, review])
  useEffect(() => {
    function syncRoute() {
      pending.current?.abort()
      const target = routeIssue()
      setReview(target)
      setModal(null)
      if (target) {
        window.scrollTo(0, 0)
      } else {
        if (location.hash) history.replaceState(null, '', location.href.split('#')[0])
        const list = history.state?.list
        if (!list) return
        setView(list.view)
        setTab(list.tab)
        setSelected(list.selected)
        setFilters(list.filters)
        setRepo(list.repo)
        setQuery(list.query)
        setSort(list.sort)
        setPage(list.page)
        requestAnimationFrame(() => window.scrollTo(0, list.y))
      }
    }
    window.addEventListener('popstate', syncRoute)
    return () => window.removeEventListener('popstate', syncRoute)
  }, [routeIssue])
  useEffect(() => {
    if (!review && location.hash) history.replaceState(null, '', location.href.split('#')[0])
  }, [review])
  function toast(message: string) {
    window.clearTimeout(timer.current)
    setNotice(message)
    timer.current = window.setTimeout(() => setNotice(''), 2400)
  }
  function go(n = 0) {
    pending.current?.abort()
    setSelected('')
    setPage(n)
  }
  function reset() {
    setFilters(defaultFilters)
    setQuery('')
    setRepo('')
    go()
  }
  function navigate(v: View) {
    pending.current?.abort()
    if (review) history.replaceState(null, '', location.href.split('#')[0])
    setReview(null)
    setView(v)
    reset()
    window.scrollTo(0, 0)
  }
  function showReview(target = issue, change?: Partial<Note>, reload = false) {
    if (!target) return
    pending.current?.abort()
    if (target.pending || (!target.demo && (reload || !target.prCheck))) {
      const controller = new AbortController()
      pending.current = controller
      setOpening(issueId(target))
      api<Issue>(
        'evidence?' + new URLSearchParams({ repo: target.repo, number: String(target.number) }),
        undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      )
        .then((i) => {
          if (controller.signal.aborted) return
          if (i.pending || !i.prCheck || issueId(i) !== issueId(target))
            throw Error('核实结果不完整，请刷新后重试。')
          if (reload) {
            const changed = !sameIssue(target, i)
            toast(changed ? '证据有更新，请重新核对。' : '已重新查询，证据没有变化。')
          }
          showReview(i, change)
        })
        .catch((err) => {
          if (!controller.signal.aborted)
            toast(err instanceof Error ? err.message : '核实失败，请重试。')
        })
        .finally(() => {
          if (pending.current === controller) setOpening('')
        })
      return
    }
    const old = notes[issueId(target)]
    if (!target.demo && last?.issues.some((i) => issueId(i) === issueId(target)))
      setLast(
        (r) => r && { ...r, issues: r.issues.map((i) => (issueId(i) === issueId(target) ? target : i)) },
      )
    const changed = old && !sameIssue(old.issue, target)
    update(target, {
      ...(changed ? { verified: [] } : {}),
      ...change,
      work: {
        step: view === 'drafts' ? 0 : (old?.work?.step ?? 0),
        ...change?.work,
        touched: new Date().toISOString(),
      },
    })
    if (review && issueId(review) === issueId(target)) {
      setReview(target)
      window.scrollTo(0, 0)
      return
    }
    const list = {
      view,
      tab,
      selected: issueId(target),
      filters,
      repo,
      query,
      sort,
      page,
      y: window.scrollY,
    }
    if (!review) history.replaceState({ list }, '', location.href.split('#')[0])
    history.pushState({ fromList: true }, '', '#review/' + encodeURIComponent(issueId(target)))
    setReview(target)
    window.scrollTo(0, 0)
  }
  function update(i: Issue, patch: Partial<Note>) {
    setNotes((prev) => {
      const next = { ...prev },
        key = issueId(i)
      const previous = prev[key]
      const note = {
        ...previous,
        issue: i.pending && previous && !previous.issue.pending ? previous.issue : i,
        ...patch,
      }
      // Merge async results with any edits made while the request was in flight.
      if (patch.work) note.work = { ...prev[key]?.work, ...patch.work }
      if (!note.work && !note.saved && !note.verified?.length && note.draft === undefined)
        delete next[key]
      else next[key] = note
      return next
    })
  }
  function save(i: Issue) {
    const saved = !notes[issueId(i)]?.saved
    update(i, { saved })
    toast(saved ? '已加入我的收藏' : '已取消收藏')
  }
  function showScan(result: Scan | null) {
    if (result) {
      setLast(result)
      // Retain edits and bookmarks, but invalidate a check if the underlying issue changed.
      setNotes((prev) => {
        const next = { ...prev }
        for (const i of result.issues) {
          const key = issueId(i),
            n = prev[key]
          if (n && !i.pending)
            next[key] = {
              ...n,
              issue: i,
              verified: sameIssue(n.issue, i) ? n.verified : [],
            }
        }
        return next
      })
    }
    setDemo(!result)
    setModal(null)
    navigate('discover')
    setTab(statusKeys.find((s) => result?.issues.some((i) => category(i) === s)) ?? 'investigate')
    setSort('rank')
    toast(result ? `已载入 ${result.issues.length} 条 Issue` : '已返回演示数据')
  }
  function showResults(result: SearchResult) {
    showScan({ ...result, repo: '' })
  }
  function close() {
    setModal(null)
  }
  function empty() {
    if (collection.length === 0) {
      if (discover)
        return (
          <Empty
            title={scan?.query ? '未找到匹配的开放 Issue' : '扫描窗口内没有开放的 Issue'}
            text={scan?.query ? '可以减少标签、语言等筛选条件。' : '可以尝试扫描其他公开仓库。'}
            action={scan?.query ? '调整搜索条件' : '扫描仓库'}
            onClick={() => setModal(scan?.query ? 'search' : 'scan')}
          />
        )
      const drafts = view === 'drafts'
      return (
        <Empty
          title={drafts ? '还没有草稿' : '还没有收藏'}
          text={
            drafts
              ? '在证据审阅页保存或编辑英文草稿，就可以在这里继续写。'
              : '点击 Issue 旁的书签，保存值得跟进的任务。'
          }
          action="发现 Issue"
          onClick={() => navigate('discover')}
        />
      )
    }
    if (query || activeFilters || repo)
      return (
        <Empty
          title="没有匹配的 Issue"
          text="试试其他关键词、分类或筛选条件。"
          action="清除搜索和筛选"
          onClick={reset}
        />
      )
    return (
      <Empty
        title="这个分类暂时没有 Issue"
        text="可以切换分类，查看其他任务。"
        action="查看其他分类"
        onClick={() => {
          setTab(category(collection[0]))
          go()
        }}
      />
    )
  }
  return (
    <>
      <header className="global">
        <div className="wrap navbar">
          <button className="brand" onClick={() => navigate('discover')}>
            <img alt="" src="/lens.svg" />
            ContribLens
          </button>
          <nav>
            {views.map(([key, Icon, text]) => (
              <button
                key={key}
                aria-current={view === key ? 'page' : undefined}
                onClick={() => navigate(key)}
              >
                <Icon />
                {text}
              </button>
            ))}
          </nav>
          <button
            className="pi-toggle"
            aria-label="Pi Agent 助手"
            aria-expanded={agentOpen}
            onClick={() => setAgentOpen((v) => !v)}
          >
            <span className="pi-orb">
              <Sparkles size={14} />
            </span>
            Pi 助手
          </button>
          <button className="btn primary scan" onClick={() => setModal(showcase ? 'tour' : 'scan')}>
            {showcase ? <Route /> : <ScanLine />}
            {showcase ? '演示指南' : '扫描仓库'}
          </button>
          <span className="divider" />
          <button
            className="icon preference"
            title="推荐偏好"
            aria-label="推荐偏好"
            onClick={() => setModal('preferences')}
          >
            <SlidersHorizontal />
          </button>
          {!showcase && <Account identity={account} data={data} status={noteError ? 'error' : sync.cloudStatus}
            syncNow={sync.syncNow} />}
        </div>
      </header>
      {(noteError || skillError || scanError) && (
        <p className="storage" role="alert">
          浏览器本地存储不可用或空间不足，部分更改将在刷新后丢失。
        </p>
      )}
      {conflict && (
        <NoteConflict
          cloud={!!conflict.cloud}
          local={notes[conflict.id]}
          remote={conflict.remote}
          resolve={async (keepLocal) => {
            const updated = await sync.resolve(keepLocal)
            if (!keepLocal && review && issueId(review) === conflict.id)
              setReview(updated?.issue ?? null)
          }}
        />
      )}
      {review && sync.stale === issueId(review) && !conflict && (
        <p className="note-stale" role="status">
          另一标签页{account.session && '或设备'}已更新当前任务。继续编辑时可对比两个版本。
          <button className="text-btn" onClick={async () => setReview((await sync.load(sync.stale))?.issue ?? null)}>
            载入最新版本
          </button>
        </p>
      )}
      {review ? (
        <Workspace
          key={issueId(review)}
          stale={sync.stale === issueId(review) || conflict?.id === issueId(review)}
          refresh={() => showReview(review, undefined, true)}
          refreshing={opening === issueId(review)}
          issue={review}
          back={() => (history.state?.fromList ? history.back() : navigate('discover'))}
          note={notes[issueId(review)]}
          update={(patch) => update(review, patch)}
          toggle={() => save(review)}
          toast={toast}
        />
      ) : view === 'records' ? (
        <Records
          notes={notes}
          open={showReview}
          remove={(i) => update(i, { work: undefined, verified: undefined })}
          exit={() => navigate('discover')}
        />
      ) : (
        <main className="wrap discover">
          <section className="hero">
            <div className="eyebrow">
              <span />
              {discover ? 'ISSUE EXPLORER' : view === 'saved' ? 'BOOKMARKS' : 'DRAFTS'}
            </div>
            <h1>
              {discover
                ? scan?.query
                  ? 'GitHub 搜索结果'
                  : '发现开源机会'
                : view === 'saved'
                  ? '我的收藏'
                  : '草稿箱'}
            </h1>
            <div className="stats">
              {discover && !scan && (
                <>
                  <b>{repos.length}</b> 个仓库 · <b>{collection.length}</b> 条示例 Issue
                  <span className="demo-mark">v0.3 · 演示数据</span>
                </>
              )}
              {discover && scan?.query && (
                <>
                  <button
                    className="text-btn query-edit"
                    onClick={() => setModal('search')}
                    title={scan.query}
                  >
                    <Search />
                    {scan.query}
                  </button>
                  · {scan.incomplete ? '部分结果' : (scan.total ?? 0).toLocaleString() + ' 条匹配'} ·
                  已取 {scan.issues.length} 条
                  <button className="text-btn" onClick={() => showScan(null)}>
                    返回演示
                  </button>
                </>
              )}
              {discover && scan && !scan.query && (
                <>
                  <b className="scan-name" title={scan.repo}>
                    {scan.repo}
                  </b>{' '}
                  · {collection.length} 条 Issue ·{' '}
                  {new Date(scan.scannedAt).toLocaleString('zh-CN', {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}{' '}
                  扫描
                  <button className="text-btn" onClick={() => showScan(null)}>
                    返回演示
                  </button>
                </>
              )}
              {!discover &&
                (view === 'saved'
                  ? `已收藏 ${collection.length} 条 Issue，随时继续调查。`
                  : `共 ${collection.length} 份草稿，发布前请核对最新讨论。`)}
            </div>
          </section>
          <div className="toolbar">
            {discover ? (
              <div className="tabs">
                {statusKeys.map((s) => {
                  const Icon = icons[s]
                  return (
                    <button
                      className={s}
                      key={s}
                      aria-pressed={s === tab}
                      onClick={() => {
                        setTab(s)
                        go()
                      }}
                    >
                      <Icon />
                      {s === 'investigate' && scan?.query ? '候选任务' : statuses[s]}
                      <b>{matches.filter((i) => category(i) === s).length}</b>
                    </button>
                  )
                })}
              </div>
            ) : (
              <h2>{view === 'saved' ? '已收藏的 Issue' : '英文草稿'}</h2>
            )}
            <div className="tools">
              {discover && !showcase && (
                <button className="btn gh-search" onClick={() => setModal('search')}>
                  <Github />
                  GitHub 搜索
                </button>
              )}
              <div className="input search">
                <Search />
                <input
                  placeholder="在列表中搜索"
                  aria-label="搜索 Issue"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    go()
                  }}
                />
                {query && (
                  <button
                    className="icon"
                    aria-label="清除搜索"
                    onClick={() => {
                      setQuery('')
                      go()
                    }}
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
              <button
                className={'btn ' + (activeFilters ? 'active-filter' : '')}
                onClick={() => setModal('filters')}
              >
                <SlidersHorizontal />
                筛选{activeFilters ? ' · ' + activeFilters : ''}
              </button>
            </div>
          </div>
          {issue ? (
            <div className="grid">
              <IssueList
                items={ranked}
                notes={notes}
                skills={skills}
                selection={issue}
                page={page}
                go={go}
                select={(i) => {
                  pending.current?.abort()
                  setSelected(issueId(i))
                }}
                save={save}
                repo={repo}
                setRepo={(r) => {
                  setRepo(r)
                  go()
                }}
                repos={repos}
                sort={sort}
                setSort={(s) => {
                  setSort(s)
                  go()
                }}
                open={() => showReview()}
                drafts={view === 'drafts'}
              />
              <IssueDetail
                key={issueId(issue)}
                issue={issue}
                skills={skills}
                review={() => showReview()}
                opening={opening === issueId(issue)}
                resume={notes[issueId(issue)]?.work?.step}
                drafts={view === 'drafts'}
              />
            </div>
          ) : (
            empty()
          )}
        </main>
      )}
      {agentOpen && (
        <Suspense fallback={<aside className="pi-shell pi-loading">正在载入 Pi…</aside>}>
          <AgentPanel
            key={(data.sharing ? 'cloud:' : 'local:') + (focus ? issueId(focus) : view)}
            conversation={data.conversation(focus ? issueId(focus) : 'overview')}
            focus={{
              issue: focus,
              note: focus ? notes[issueId(focus)] : undefined,
              skills,
              issues:
                view === 'records'
                  ? Object.values(notes)
                      .filter((n) => n.work)
                      .map((n) => n.issue)
                  : ranked,
              workspace: !!review,
            }}
            close={() => setAgentOpen(false)}
            open={showReview}
            showResults={showResults}
            preferences={() => setModal('preferences')}
            onSearch={() => setModal('search')}
          />
        </Suspense>
      )}
      {modal === 'tour' && (
        <Dialog title="第一次开源贡献" close={close}>
          <p>用示例 #218 体验从核对需求到合并 PR 的全过程。</p>
          <ol className="tour">
            <li><b>核对需求</b>　阅读 Issue、关联工作和讨论，逐项确认。</li>
            <li><b>尝试修复</b>　点击 Pi 助手的「演练修复与验证」，检查差异后采纳补丁。也可按步骤手动修改。</li>
            <li><b>模拟提交</b>　查看回归结果，审阅 PR 草稿，模拟提交并切换评审状态。</li>
          </ol>
          <p className="explain">这里使用虚构任务和内置文档检查。记录只保存在此浏览器中。演示不会连接 GitHub、外部模型或执行代码。</p>
          <footer>
            <button className="text-btn" onClick={close}>自主探索</button>
            <button className="btn primary" onClick={() => {
              close()
              showReview(demoIssues.find((i) => i.number === 218), { work: { step: 0 } })
              setAgentOpen(true)
            }}>体验 #218</button>
          </footer>
        </Dialog>
      )}
      {modal === 'search' && (
        <GitHubSearch
          skills={skills}
          close={close}
          onResult={showResults}
          initial={query || scan?.query || ''}
        />
      )}
      {modal === 'preferences' && (
        <Preferences
          skills={skills}
          close={close}
          save={(v) => {
            setSkills(v)
            go()
            close()
            toast('推荐偏好已更新')
          }}
        />
      )}
      {modal === 'filters' && (
        <FilterDialog
          value={filters}
          issues={collection}
          close={close}
          save={(v) => {
            setFilters(v)
            go()
            close()
          }}
        />
      )}
      {modal === 'scan' && (
        <ScanDialog
          close={close}
          onResult={showScan}
          current={last?.query ? null : last}
          demo={demo || !!scan?.query}
        />
      )}
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
    </>
  )
}

void identity().then(async (account) => {
  setLocalAccount(account.session?.user.id)
  const initial = await initialNotes(account.session?.user.id)
  createRoot(document.getElementById('root')!).render(<App account={account} initial={initial} />)
})
