import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Bookmark,
  CheckCircle2,
  Compass,
  ListTodo,
  Shuffle,
  RefreshCw,
  UserRound,
  GraduationCap,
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
import { Dialog, FilterDialog, ScanDialog } from './Controls'
import { Empty, IssueDetail, IssueList, pageSize } from './IssueList'
import './pull.css'
import './workspace.css'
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
import { PersonalSpace, syncLabel, type PersonalSection } from './Account'
import { OpenTasks, Progress, activeTasks } from './Progress'
import { batchOrder, freshBatch, useDiscovery, timeText, type Source } from './discovery'
import './desktop.css'
import './site.css'
import './contrast.css'
import './mobile.css'
import { identity, type Identity } from './session'
import { useAccountData } from './accountData'

const showcase = import.meta.env.MODE === 'showcase'
const Workspace = lazy(() => import('./Workspace').then(({ Workspace }) => ({ default: Workspace })))
const Records = lazy(() => import('./Workspace').then(({ Records }) => ({ default: Records })))
const AgentPanel = lazy(() => import('./AgentPanel'))

const views = [
  ['discover', Compass, '发现 Issue'],
  ['progress', ListTodo, '进行中'],
  ['saved', Bookmark, '我的收藏'],
  ['drafts', FilePenLine, '草稿箱'],
  ['records', Route, '贡献记录'],
] as const
const icons = { investigate: CheckCircle2, discuss: MessagesSquare, active: GitPullRequest }

function App({ initial, account }: { account: Identity; initial: Awaited<ReturnType<typeof initialNotes>> }) {
  const [last, setLast, scanError] = useLocal<Scan | null>('last', null)
  const [source, setSource] = useLocal<Source>(
    'source',
    showcase || new URLSearchParams(location.search).has('demo') ? 'demo' : 'home',
  )
  const mode: Source = showcase ? 'demo' : source === 'scan' && !last ? 'home' : source
  const [batch, setBatch] = useState(() => freshBatch())
  const [section, setSection] = useState<PersonalSection | undefined>(() =>
    location.hash.startsWith('#space/')
      ? location.hash.endsWith('account')
        ? 'account'
        : location.hash.endsWith('preferences')
          ? 'preferences'
          : 'profile'
      : undefined,
  )
  const [feedTab, changeFeedTab] = useState<'all' | 'new' | 'help'>('all')
  const [view, setView] = useState<View>('discover')
  const [tab, setTab] = useState<Status>(() => {
    if (mode === 'scan' && last)
      return statusKeys.find((s) => last.issues.some((i) => category(i) === s)) ?? 'investigate'
    return 'investigate'
  })
  const [query, setQuery] = useState('')
  const [repo, setRepo] = useState('')
  const [filters, setFilters] = useState(defaultFilters)
  const [sort, setSort] = useState(mode === 'home' ? 'mixed' : 'rank')
  const [currentPage, setPage] = useState(0)
  const [selected, setSelected] = useState('')
  const [modal, setModal] = useState<'search' | 'scan' | 'filters' | 'tour' | null>(null)
  const [agentOpen, setAgentOpen] = useState(false)
  const [opening, setOpening] = useState('')
  const pending = useRef<AbortController | null>(null)
  const [notice, setNotice] = useState('')
  const data = useAccountData(account.session)
  const sync = useNotes(initial, account.session, data.onRecords, data.sharing)
  useEffect(() => {
    if (account.message) toast(account.message)
  }, [account.message])
  const { notes, update: setNotes, failed: noteError, conflict } = sync
  const { skills, failed: skillError } = data
  const status = noteError ? 'error' : sync.cloudStatus
  const discovery = useDiscovery(mode === 'home', skills)
  const tasks = activeTasks(notes)
  const profile = {
    experience: data.experience,
    timeBudget: data.timeBudget,
    favorites: new Set(
      Object.values(notes)
        .filter((n) => n.saved)
        .map((n) => n.issue.repo.toLowerCase()),
    ),
  }
  const homeState = useRef<{
    sort: string
    tab: Status
    query: string
    repo: string
    selected: string
    page: number
    filters: typeof defaultFilters
    y: number
  } | null>(null)
  const routeIssue = useCallback(() => {
    if (!location.hash.startsWith('#review/')) return null
    const candidates = [...demoIssues, ...Object.values(notes).map((n) => n.issue), ...(last?.issues ?? [])]
    return candidates.find((i) => '#review/' + encodeURIComponent(issueId(i)) === location.hash) ?? null
  }, [last, notes])
  const [selectedReview, setReview] = useState(routeIssue)
  const review = selectedReview && (notes[issueId(selectedReview)]?.issue ?? selectedReview)
  const timer = useRef<number | undefined>(undefined)
  const discover = view === 'discover'
  const scan = mode === 'scan' ? last : null
  const home = mode === 'home' && discover
  const allIssues = home ? (discovery.feed?.issues ?? []) : (scan?.issues ?? demoIssues)
  const collection = discover
    ? allIssues
    : Object.values(notes)
        .filter((n) => (view === 'saved' ? n.saved : n.draft !== undefined))
        .map((n) => n.issue)
  const repos = Array.from(new Map(collection.map((i) => [i.repo, i])).values())
  const matches = filterIssues(collection, query, repo, filters)
  const feedTabs = [
    ['all', '为你推荐', (i: Issue) => !!i],
    ['new', '新手友好', (i: Issue) => i.labels.some((l) => /good first|beginner/i.test(l))],
    ['help', '欢迎协助', (i: Issue) => i.labels.some((l) => /help wanted/i.test(l))],
  ] as const
  const candidates = matches.filter(
    (i) => !discover || (home ? feedTabs.find((t) => t[0] === feedTab)![2](i) : category(i) === tab),
  )
  const ranks = new Map(candidates.map((i) => [i, score(i, skills, profile)]))
  const rank = (i: Issue) => ranks.get(i) ?? 0
  const ranked =
    home && sort === 'mixed'
      ? batchOrder(candidates, rank, batch, issueId)
      : candidates.sort((a, b) =>
          sort === 'recent'
            ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
            : sort === 'comments'
              ? b.comments - a.comments
              : rank(b) - rank(a),
        )
  const page = Math.max(0, Math.min(currentPage, Math.ceil(ranked.length / pageSize) - 1))
  const issue =
    ranked.slice(page * pageSize, (page + 1) * pageSize).find((i) => issueId(i) === selected) ||
    ranked[page * pageSize]
  const focus = review ?? (view === 'records' || view === 'progress' ? undefined : issue)
  const nav = section ? 'space' : review ? 'progress' : view
  const activeFilters = Object.values(filters).filter(Boolean).length

  useEffect(() => {
    document.title =
      (section
        ? '个人空间'
        : review
          ? review.title
          : view === 'discover'
            ? '发现适合你的 GitHub Issue'
            : views.find(([key]) => view === key)?.[2]) + ' · ContribLens'
  }, [view, review, section])
  useEffect(() => {
    function syncRoute() {
      pending.current?.abort()
      if (location.hash.startsWith('#space/')) {
        setSection(
          location.hash.endsWith('account')
            ? 'account'
            : location.hash.endsWith('preferences')
              ? 'preferences'
              : 'profile',
        )
        return
      }
      setSection(undefined)
      const target = routeIssue()
      setReview(target)
      setModal(null)
      if (target) {
        window.scrollTo(0, 0)
      } else {
        if (location.hash) history.replaceState(null, '', location.href.split('#')[0])
        const list = history.state?.list
        if (!list) {
          setView('discover')
          return
        }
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
    if (!section && !review && location.hash && !location.hash.startsWith('#review/'))
      history.replaceState(null, '', location.href.split('#')[0])
  }, [review, section])
  // A new device may receive the saved task after the initial session check.
  useEffect(() => {
    if (!review && !section && location.hash.startsWith('#review/')) {
      const target = routeIssue()
      if (target) setReview(target)
    }
  }, [routeIssue, review, section])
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
  function rememberList() {
    const list = { view, tab, selected, filters, repo, query, sort, page, y: window.scrollY }
    if (discover && !review && !section) homeState.current = list
    if (!review && !section) history.replaceState({ list }, '', location.href.split('#')[0])
  }
  function personal(target: PersonalSection = 'profile') {
    pending.current?.abort()
    rememberList()
    setAgentOpen(false)
    if (section) history.replaceState(history.state, '', '#space/' + target)
    else history.pushState({ fromApp: true }, '', '#space/' + target)
    setSection(target)
    window.scrollTo(0, 0)
  }
  function changeSection(next: PersonalSection) {
    history.replaceState(history.state, '', '#space/' + next)
    setSection(next)
  }
  function navigate(v: View, clear = false) {
    pending.current?.abort()
    if (!review && !section) rememberList()
    if (review || section) history.replaceState(null, '', location.href.split('#')[0])
    setReview(null)
    setSection(undefined)
    setView(v)
    const before = homeState.current
    if (!clear && v === 'discover' && before && (!discover || review || section)) {
      setSort(before.sort)
      setTab(before.tab)
      setQuery(before.query)
      setRepo(before.repo)
      setSelected(before.selected)
      setPage(before.page)
      setFilters(before.filters)
      requestAnimationFrame(() => window.scrollTo(0, before.y))
    } else {
      reset()
      window.scrollTo(0, 0)
    }
  }
  function switchSource(next: Source) {
    navigate('discover', true)
    homeState.current = null
    setSource(next)
    setSort(next === 'home' ? 'mixed' : 'rank')
    setTab('investigate')
    changeFeedTab('all')
    setBatch(freshBatch())
  }
  function shuffle() {
    setBatch(freshBatch(ranked.slice(page * pageSize, (page + 1) * pageSize).map(issueId)))
    setSort('mixed')
    go()
  }
  function showReview(target = issue, change?: Partial<Note>, reload = false, preview = false) {
    if (!target) return
    pending.current?.abort()
    const known = notes[issueId(target)]
    if (
      !reload &&
      target.pending &&
      known?.work &&
      known.issue.prCheck &&
      known.issue.updatedAt === target.updatedAt
    )
      target = known.issue
    if (!preview && (target.pending || (!target.demo && (reload || !target.prCheck)))) {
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
          if (controller.signal.aborted) return
          if (!reload && target.pending && !change) {
            showReview(target, undefined, false, true)
            toast('核实暂不可用，已打开原文。提交前请刷新证据。')
          } else toast(err instanceof Error ? err.message : '核实失败，请重试。')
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
        step: view === 'drafts' && !review ? 0 : (old?.work?.step ?? 0),
        archived: false,
        startedAt: old?.work?.startedAt ?? old?.work?.touched ?? new Date().toISOString(),
        via: old?.work?.via ?? (target.demo ? 'demo' : scan?.query ? 'search' : scan ? 'scan' : 'feed'),
        ...change?.work,
        touched: new Date().toISOString(),
      },
    })
    if (review && issueId(review) === issueId(target)) {
      setReview(target)
      window.scrollTo(0, 0)
      return
    }
    if (!review) {
      setSelected(issueId(target))
      if (discover)
        homeState.current = {
          sort,
          tab,
          query,
          repo,
          filters,
          page,
          selected: issueId(target),
          y: window.scrollY,
        }
      history.replaceState(
        {
          list: { view, tab, selected: issueId(target), filters, repo, query, sort, page, y: window.scrollY },
        },
        '',
        location.href.split('#')[0],
      )
    }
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
      if (!note.work && !note.saved && !note.verified?.length && note.draft === undefined) delete next[key]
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
    setModal(null)
    switchSource(result ? 'scan' : 'demo')
    setTab(statusKeys.find((s) => result?.issues.some((i) => category(i) === s)) ?? 'investigate')
    setSort('rank')
    toast(result ? `已载入 ${result.issues.length} 条 Issue` : '已返回演示数据')
  }
  function showResults(result: SearchResult) {
    if (window.innerWidth < 1010) setAgentOpen(false)
    showScan({ ...result, repo: '' })
  }
  function close() {
    setModal(null)
  }
  function empty() {
    if (home && !collection.length) {
      if (discovery.loading)
        return (
          <div className="card waiting-feed" role="status">
            <RefreshCw className="spinning" />
            正在读取 GitHub 公开 Issue…
          </div>
        )
      return (
        <Empty
          title="暂时无法获取推荐"
          text={discovery.error || '未找到开放的 Issue。'}
          action="重新加载"
          onClick={discovery.refresh}
        />
      )
    }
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
          if (home) changeFeedTab('all')
          else setTab(category(collection[0]))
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
            <img alt="" width="35" height="35" src="/lens.svg" />
            ContribLens
          </button>
          <nav>
            {views.map(([key, Icon, text]) => (
              <button
                key={key}
                aria-label={text}
                aria-current={nav === key ? 'page' : undefined}
                onClick={() => navigate(key)}
              >
                <Icon />
                {text}
                {key === 'progress' && tasks.length > 0 && <small>{tasks.length}</small>}
              </button>
            ))}
          </nav>
          <button
            className="pi-toggle"
            aria-label="Pi Agent 助手"
            aria-expanded={agentOpen}
            onClick={() => {
              if (section) navigate('discover')
              setAgentOpen((v) => !v)
            }}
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
            className="personal-nav"
            aria-label="个人空间"
            aria-current={section ? 'page' : undefined}
            onClick={() => personal(data.conflict ? 'account' : 'profile')}
            title="个人空间"
          >
            <span>
              {data.displayName || account.session ? (
                Array.from(data.displayName || account.session?.user.login || '')[0]?.toUpperCase()
              ) : (
                <UserRound />
              )}
            </span>
            <div>
              个人空间<small>{account.session ? syncLabel(data, status) : '游客模式'}</small>
            </div>
          </button>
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
            if (!keepLocal && review && issueId(review) === conflict.id) setReview(updated?.issue ?? null)
          }}
        />
      )}
      {review && sync.stale === issueId(review) && !conflict && (
        <p className="note-stale" role="status">
          另一标签页{account.session && '或设备'}已更新当前任务。继续编辑时可对比两个版本。
          <button
            className="text-btn"
            onClick={async () => setReview((await sync.load(sync.stale))?.issue ?? null)}
          >
            载入最新版本
          </button>
        </p>
      )}
      {section ? (
        <PersonalSpace
          section={section}
          setTab={changeSection}
          identity={account}
          data={data}
          status={status}
          notes={notes}
          toast={toast}
          syncNow={sync.syncNow}
          back={() => (history.state?.fromApp ? history.back() : navigate('discover'))}
        />
      ) : review ? (
        <Suspense
          fallback={
            <main className="wrap waiting-feed" role="status">
              正在载入工作区…
            </main>
          }
        >
          <div className="wrap task-tabs">
            <OpenTasks
              tasks={tasks}
              open={(i) => showReview(i)}
              list={() => navigate('progress')}
              current={review}
            />
          </div>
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
        </Suspense>
      ) : view === 'progress' ? (
        <Progress
          tasks={tasks}
          open={(i) => showReview(i)}
          list={() => navigate('discover')}
          records={() => navigate('records')}
          archive={(i) => {
            update(i, { work: { archived: true } })
            toast('已归档到贡献记录')
          }}
        />
      ) : view === 'records' ? (
        <Suspense
          fallback={
            <main className="wrap waiting-feed" role="status">
              正在载入贡献记录…
            </main>
          }
        >
          <Records
            notes={notes}
            open={showReview}
            remove={(i) => update(i, { work: undefined, verified: undefined })}
            exit={() => navigate('discover')}
          />
        </Suspense>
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
              {home && (
                <>
                  <Github size={15} /> <b>{repos.length}</b> 个仓库 · <b>{collection.length}</b> 条公开 Issue
                  {discovery.feed && (
                    <span>
                      {' '}
                      · {timeText(discovery.feed.fetchedAt)} 更新{discovery.feed.partial && ' · 部分结果'}
                    </span>
                  )}
                  <button
                    className="icon"
                    title="刷新 GitHub 推荐"
                    aria-label="刷新 GitHub 推荐"
                    disabled={discovery.loading}
                    onClick={() => {
                      reset()
                      discovery.refresh()
                    }}
                  >
                    <RefreshCw size={15} className={discovery.loading ? 'spinning' : ''} />
                  </button>
                </>
              )}
              {discover && mode === 'demo' && (
                <>
                  <b>{repos.length}</b> 个仓库 · <b>{collection.length}</b> 条示例 Issue
                  <span className="demo-mark">演示数据</span>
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
                  · {scan.incomplete ? '部分结果' : (scan.total ?? 0).toLocaleString() + ' 条匹配'} · 已取{' '}
                  {scan.issues.length} 条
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
                </>
              )}
              {!discover &&
                (view === 'saved'
                  ? `已收藏 ${collection.length} 条 Issue，随时继续调查。`
                  : `共 ${collection.length} 份草稿，发布前请核对最新讨论。`)}
            </div>
            {discover && !showcase && (
              <div className="feed-actions">
                {home ? (
                  <button className="btn" onClick={shuffle} disabled={ranked.length < 2}>
                    <Shuffle />
                    换一批
                  </button>
                ) : (
                  <button className="btn" onClick={() => switchSource('home')}>
                    <Compass />
                    返回推荐
                  </button>
                )}
                {mode !== 'demo' && (
                  <button className="btn" onClick={() => switchSource('demo')}>
                    <GraduationCap />
                    演示练习
                  </button>
                )}
              </div>
            )}
          </section>
          {home && discovery.error && discovery.feed && (
            <p className="feed-notice">本次刷新失败，保留上次结果。{discovery.error}</p>
          )}
          <div className="toolbar">
            {home ? (
              <div className="tabs feed-tabs">
                {feedTabs.map(([code, label, filter]) => (
                  <button
                    key={code}
                    aria-pressed={feedTab === code}
                    onClick={() => {
                      changeFeedTab(code)
                      go()
                    }}
                  >
                    {label}
                    <b>{matches.filter(filter).length}</b>
                  </button>
                ))}
              </div>
            ) : discover ? (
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
                  maxLength={256}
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
                profile={profile}
                mixed={home}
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
              >
                <IssueDetail
                  profile={profile}
                  inProgress={!!notes[issueId(issue)]?.work && !notes[issueId(issue)]?.work?.archived}
                  key={issueId(issue)}
                  issue={
                    issue.pending &&
                    notes[issueId(issue)]?.issue.prCheck &&
                    notes[issueId(issue)].issue.updatedAt === issue.updatedAt
                      ? notes[issueId(issue)].issue
                      : issue
                  }
                  skills={skills}
                  review={() => showReview()}
                  opening={opening === issueId(issue)}
                  resume={notes[issueId(issue)]?.work?.step}
                  drafts={view === 'drafts'}
                />
              </IssueList>
            </div>
          ) : (
            empty()
          )}
        </main>
      )}
      {!showcase && (
        <footer className="wrap site-footer">
          <span>ContribLens</span>
          <a href="/privacy.html" target="_blank" rel="noreferrer">
            隐私政策
          </a>
          <a href="/terms.html" target="_blank" rel="noreferrer">
            条款与条件
          </a>
        </footer>
      )}
      {agentOpen && (
        <Suspense fallback={<aside className="pi-shell pi-loading">正在载入 Pi…</aside>}>
          <AgentPanel
            key={(data.sharing ? 'cloud:' : 'local:') + (focus ? issueId(focus) : view)}
            conversation={data.conversation(focus ? issueId(focus) : 'overview')}
            focus={{
              issue: focus,
              note: focus ? notes[issueId(focus)] : undefined,
              profile,
              skills,
              issues:
                view === 'records' || view === 'progress'
                  ? Object.values(notes)
                      .filter((n) => n.work)
                      .map((n) => n.issue)
                  : ranked,
              workspace: !!review,
            }}
            close={() => setAgentOpen(false)}
            open={(target, change) => {
              if (window.innerWidth < 1010) setAgentOpen(false)
              showReview(target, change)
            }}
            showResults={showResults}
            preferences={() => personal('preferences')}
            onSearch={() => setModal('search')}
          />
        </Suspense>
      )}
      {modal === 'tour' && (
        <Dialog title="第一次开源贡献" close={close}>
          <p>用示例 #218 体验从核对需求到合并 PR 的全过程。</p>
          <ol className="tour">
            <li>
              <b>核对需求</b>　阅读 Issue、关联工作和讨论，逐项确认。
            </li>
            <li>
              <b>尝试修复</b>　点击 Pi 助手的「演练修复与验证」，检查差异后采纳补丁。也可按步骤手动修改。
            </li>
            <li>
              <b>模拟提交</b>　查看回归结果，审阅 PR 草稿，模拟提交并切换评审状态。
            </li>
          </ol>
          <p className="explain">
            这里使用虚构任务和内置文档检查。记录只保存在此浏览器中。演示不会连接 GitHub、外部模型或执行代码。
          </p>
          <footer>
            <button className="text-btn" onClick={close}>
              自主探索
            </button>
            <button
              className="btn primary"
              onClick={() => {
                close()
                showReview(
                  demoIssues.find((i) => i.number === 218),
                  { work: { step: 0 } },
                )
                setAgentOpen(true)
              }}
            >
              体验 #218
            </button>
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
          demo={mode !== 'scan' || !!scan?.query}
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
