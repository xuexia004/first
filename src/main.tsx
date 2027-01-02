import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Tooltip } from './Tooltip'
import {
  Bookmark,
  CheckCircle2,
  Compass,
  ListTodo,
  Shuffle,
  TrendingUp,
  RefreshCw,
  UserRound,
  GraduationCap,
  FilePenLine,
  GitPullRequest,
  Github,
  PanelsTopLeft,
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
  localKey,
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
import { api, evidenceChanged, invalidateEvidence, staleTracking, timelinePulls, type StatusListener } from './workflow'
import type { SearchResult } from './search'
import type { TrendOptions } from './Trends'
import { useStarCounts, type StarRange } from './StarFilter'
import './style.css'
import './agent.css'
import './account.css'
import { PersonalSpace, syncLabel, type PersonalSection } from './Account'
import { OpenTasks, Progress, activeTasks } from './Progress'
import { useResolvedLanguages, batchOrder, freshBatch, useDiscovery, timeText, type Source, type Thread } from './discovery'
import './desktop.css'
import './site.css'
import './contrast.css'
import './mobile.css'
import './stars.css'
import { identity, type Identity } from './session'
import { useAccountData } from './accountData'
import { Dashboard, NewsDesk, activeDays } from './Dashboard'
import { DiscoverCover } from './DiscoverCover'
import { RepoSearch } from './RepoSearch'
import { IssueAI } from './IssueAI'
import './dashboard.css'
import './explorer.css'

const showcase = import.meta.env.MODE === 'showcase'
const Trends = lazy(() => import('./Trends'))
const Workspace = lazy(() => import('./Workspace').then(({ Workspace }) => ({ default: Workspace })))
const Records = lazy(() => import('./Workspace').then(({ Records }) => ({ default: Records })))
const AgentPanel = lazy(() => import('./AgentPanel'))

const views = [
  ['discover', Compass, '发现 Issue'],
  ['trends', TrendingUp, 'GitHub 热榜'],
  ['progress', ListTodo, '进行中'],
  ['saved', Bookmark, '我的收藏'],
  ['drafts', FilePenLine, '草稿箱'],
  ['records', Route, '贡献记录'],
] as const
const icons = { investigate: CheckCircle2, discuss: MessagesSquare, active: GitPullRequest }

type ListState = {
  view: View
  trend?: TrendOptions
  source: Source
  scanId?: string
  tab: Status
  feedTab: 'all' | 'new' | 'help'
  batch: ReturnType<typeof freshBatch>
  sort: string
  query: string
  repo: string
  filters: typeof defaultFilters
  page: number
  selected: string
  expanded: boolean
  order: string[]
  y: number
}

// A history entry carries only a lookup key. Keep the last few result sets per
// account in this tab; storage quotas must not prevent in-page navigation.
function recentScans() {
  const key = localKey('recent-scans')
  let entries: { id: string; scan: Scan }[] = []
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '[]')
    if (Array.isArray(saved)) entries = saved.filter((row) => Array.isArray(row?.scan?.issues)).slice(0, 4)
  } catch {
    // Fall back to memory if this tab cannot use sessionStorage.
  }
  return {
    get: (id?: string) => id ? entries.find((row) => row.id === id)?.scan : undefined,
    remember(scan: Scan) {
      const existing = entries.find((row) => row.scan === scan)
      if (existing) return existing.id
      const id = crypto.randomUUID()
      entries = [{ id, scan }, ...entries.slice(0, 3)]
      try {
        // Leave space for unsent Pi messages when a result includes long issue bodies.
        const keep = entries.slice()
        while (keep.length && JSON.stringify(keep).length > 1_000_000) keep.pop()
        sessionStorage.setItem(key, JSON.stringify(keep))
      } catch {
        // The in-memory entries still work until the page is reloaded.
      }
      return id
    },
  }
}

function listView(): View {
  return views.find(([name]) => (!showcase || name !== 'trends') && location.hash === '#' + name)?.[0] ?? 'discover'
}

function savedList(owner: string): ListState | undefined {
  const state = history.state
  return state?.owner === owner && state.list?.view === listView() ? state.list : undefined
}

function missingScan(list: ListState, snapshot?: Scan) {
  return !snapshot && (!!list.scanId || (list.view === 'discover' && list.source === 'scan'))
}

// A history entry preserves the result set, not a second authoritative copy
// of a task's evidence. Linked PRs can change without touching updatedAt.
function withTaskEvidence(row: Issue, notes: Record<string, Note>) {
  const note = notes[issueId(row)]
  if (row.demo || !note?.work || note.issue.pending || Date.parse(row.updatedAt) > Date.parse(note.issue.updatedAt))
    return row
  return note.issue
}

function restoredTab(list: ListState, scan: Scan | undefined, notes: Record<string, Note>) {
  const target = scan?.issues.find(i => issueId(i) === list.selected)
  return target ? category(withTaskEvidence(target, notes)) : list.tab
}

function publicIssueUrl(hash: string) {
  try {
    const id = decodeURIComponent(hash.slice('#review/'.length))
    const match = /^([\w-]{1,39}\/(?!\.{1,2}#)[\w.-]{1,100})#([1-9]\d{0,9})$/.exec(id)
    if (match) return 'https://github.com/' + match[1] + '/issues/' + match[2]
  } catch {
    // A copied fragment can contain incomplete percent escapes.
  }
}

function App({ initial, account }: { account: Identity; initial: Awaited<ReturnType<typeof initialNotes>> }) {
  const owner = account.session?.user.id ?? 'guest'
  const [recent] = useState(recentScans)
  const demoLink = showcase || new URLSearchParams(location.search).get('demo') === '1'
  const [{ start, expired, otherOwner }] = useState(() => {
    const list = savedList(owner)
    const otherOwner = history.state?.owner != null && history.state.owner !== owner
    const expired = !!list && missingScan(list, recent.get(list.scanId))
    return { start: expired || (demoLink && list?.source !== 'demo') ? undefined : list, expired, otherOwner }
  })
  const [storedScan, setLast, scanError] = useLocal<Scan | null>('last', null)
  const [restoredScan, setRestoredScan] = useState(() => recent.get(start?.scanId))
  const last = restoredScan ?? storedScan
  // Only an explicit switch changes the default for new tabs. Reload and
  // history traversal restore a source and its matching snapshot together.
  const [defaultSource, setDefaultSource] = useLocal<Source>('source', 'home')
  const [source, setSource] = useState<Source>(() => expired || otherOwner ? 'home' : start?.source ?? defaultSource)
  const mode: Source = demoLink ? 'demo' : source === 'scan' && !last ? 'home' : source
  const [batch, setBatch] = useState(() => start?.batch ?? freshBatch())
  const [section, setSection] = useState<PersonalSection | undefined>(() =>
    location.hash.startsWith('#space/')
      ? location.hash.endsWith('account')
        ? 'account'
        : location.hash.endsWith('preferences')
          ? 'preferences'
          : 'profile'
      : undefined,
  )
  const [feedTab, changeFeedTab] = useState<ListState['feedTab']>(start?.feedTab ?? 'all')
  const [view, setView] = useState<View>(listView)
  const [trend, setTrend] = useState<TrendOptions>(() =>
    start?.trend ?? { days: 7, metric: 'total', multi: true })
  const [tab, setTab] = useState<Status>(() => {
    if (start) return restoredTab(start, restoredScan, initial.notes)
    if (mode === 'scan' && last)
      return statusKeys.find(s => last.issues.some(i => category(withTaskEvidence(i, initial.notes)) === s)) ?? 'investigate'
    return 'investigate'
  })
  const [query, setQuery] = useState(start?.query ?? '')
  const [repoQuery, setRepoQuery] = useState('')
  const [repo, setRepo] = useState(start?.repo ?? '')
  const [filters, setFilters] = useState({ ...defaultFilters, ...start?.filters })
  const [sort, setSort] = useState(start?.sort ?? (mode === 'home' ? 'mixed' : 'rank'))
  const [currentPage, setPage] = useState(start?.page ?? 0)
  const [selected, setSelected] = useState(start?.selected ?? '')
  const [expanded, setExpanded] = useState(start?.expanded ?? false)
  const [order, setOrder] = useState<string[]>(start?.order ?? [])
  const restoreY = useRef(start?.y)
  const [modal, setModal] = useState<'search' | 'edit-search' | 'repos' | 'scan' | 'filters' | 'tour' | null>(null)
  const [scanTarget, setScanTarget] = useState('')
  const [folded, fold] = useLocal('fold-board', false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [opening, setOpening] = useState('')
  const [evidenceFailure, setEvidenceFailure] = useState<{ id: string; reason: string }>()
  const pending = useRef<AbortController | null>(null)
  const [notice, setNotice] = useState('')
  const data = useAccountData(account.session)
  const sync = useNotes(initial, account.session, data.onRecords, data.sharing)
  useEffect(() => {
    if (account.message) toast(account.message)
    else if (expired && !demoLink) toast('该次搜索或扫描记录已过期，请重新查询。')
  }, [account.message])
  const { notes, update: setNotes, failed: noteError, conflict } = sync
  const { skills, failed: skillError } = data
  const status = noteError ? 'error' : sync.cloudStatus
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
  const homeState = useRef<ListState | null>(null)
  const routeIssue = useCallback(() => {
    if (!location.hash.startsWith('#review/')) return null
    const candidates = [...demoIssues, ...Object.values(notes).map((n) => n.issue), ...(last?.issues ?? [])]
    return candidates.find((i) => '#review/' + encodeURIComponent(issueId(i)) === location.hash) ?? null
  }, [last, notes])
  const [selectedReview, setReview] = useState(routeIssue)
  const [reviewLink, setReviewLink] = useState(() => location.hash.startsWith('#review/') ? location.hash : '')
  const review = selectedReview && (notes[issueId(selectedReview)]?.issue ?? selectedReview)
  const unresolved = !review && !!reviewLink
  const external = unresolved && publicIssueUrl(reviewLink)
  const timer = useRef<number | undefined>(undefined)
  const discover = view === 'discover'
  const scan = mode === 'scan' ? last : null
  const home = mode === 'home' && discover
  const discovery = useDiscovery(home && !section && !review && !unresolved, skills,
    !!(agentOpen || selected || currentPage || opening || order.length))
  const allIssues = (home ? (discovery.feed?.issues ?? []) : (scan?.issues ?? demoIssues))
    .map(i => withTaskEvidence(i, notes))
  const sourceIssues = discover
    ? allIssues
    : Object.values(notes)
        .filter((n) => (view === 'saved' ? n.saved : n.draft !== undefined))
        .map((n) => n.issue)
  const collection = useResolvedLanguages(sourceIssues)
  const repos = Array.from(new Map(collection.map((i) => [i.repo, i])).values())
  const byStars = !!(filters.minStars || filters.maxStars)
  const canSortStars = !home && discover
  const listSort = !canSortStars && sort === 'stars' ? (home ? 'mixed' : 'rank') : sort
  const needStars = (byStars || listSort === 'stars') && !section && !review && !unresolved &&
    (discover || view === 'saved' || view === 'drafts')
  const stars = useStarCounts(collection.filter((i) => !i.demo).map((i) => i.repo), needStars)
  function starCount(i: Issue) {
    if (!needStars) return undefined
    if (i.demo) return i.repo.endsWith('/python-sdk') ? 12500 : 1600
    return stars.counts[i.repo.toLowerCase()]
  }
  const matches = filterIssues(collection, query, repo, filters).filter((i) => {
    if (!byStars) return true
    const n = starCount(i)
    return n !== undefined && (!filters.minStars || n >= +filters.minStars) &&
      (!filters.maxStars || n <= +filters.maxStars)
  })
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
    home && listSort === 'mixed'
      ? batchOrder(candidates, rank, batch, issueId)
      : candidates.sort((a, b) =>
          listSort === 'stars'
            ? (starCount(b) ?? -1) - (starCount(a) ?? -1) || rank(b) - rank(a)
            : sort === 'recent'
            ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
            : sort === 'comments'
              ? b.comments - a.comments
              : rank(b) - rank(a),
        )
  // Bookmarking and late language metadata change scores. Keep the current batch
  // in place until the next search, filter, sort or refresh, showing the new scores.
  if (order.length) {
    const positions = new Map(order.map((id, index) => [id, index]))
    const position = (i: Issue) => positions.get(issueId(i)) ?? order.length
    ranked.sort((a, b) => position(a) - position(b))
  }
  const selectedIndex = ranked.findIndex((i) => issueId(i) === selected)
  const page = selectedIndex >= 0
    ? Math.floor(selectedIndex / pageSize)
    : Math.max(0, Math.min(currentPage, Math.ceil(ranked.length / pageSize) - 1))
  const issue = ranked[selectedIndex] ?? ranked[page * pageSize]
  const focus = review ?? (unresolved || view === 'trends' || view === 'records' || view === 'progress' ? undefined : issue)
  const nav = section ? 'space' : review || unresolved ? 'progress' : view
  const activeFilters = [filters.label, filters.language, filters.unassigned, filters.withoutPR, byStars].filter(Boolean).length

  useEffect(() => {
    document.title =
      (section
        ? '个人空间'
        : review
          ? review.title
          : unresolved
            ? '查找贡献任务'
            : view === 'discover'
              ? '发现适合你的 GitHub Issue'
              : views.find(([key]) => view === key)?.[2]) + ' · ContribLens'
  }, [view, review, section, unresolved])
  function restoreList(list: ListState) {
    setView(list.view)
    if (list.trend) setTrend(list.trend)
    const snapshot = recent.get(list.scanId)
    if (missingScan(list, snapshot)) {
      setRestoredScan(undefined)
      setSource('home')
      reset()
      toast('该次搜索或扫描记录已过期，请重新查询。')
      window.scrollTo(0, 0)
      return
    }
    setRestoredScan(snapshot)
    setSource(list.source)
    setTab(restoredTab(list, snapshot, notes))
    changeFeedTab(list.feedTab)
    setBatch(list.batch)
    setSelected(list.selected)
    setExpanded(list.expanded)
    setOrder(list.order)
    setFilters({ ...defaultFilters, ...list.filters })
    setRepo(list.repo)
    setQuery(list.query)
    setSort(list.sort)
    setPage(list.page)
    restoreY.current = list.y
  }
  // The browser can go Forward as soon as the restored list is painted.
  useLayoutEffect(() => {
    function syncRoute() {
      pending.current?.abort()
      setModal(null)
      // History traversal can reopen a different task. Restore its draft only on demand.
      if (location.hash.startsWith('#review/') || location.hash.startsWith('#space/') || window.innerWidth < 1010)
        setAgentOpen(false)
      restoreY.current = undefined
      if (location.hash.startsWith('#space/')) {
        setSection(
          location.hash.endsWith('account')
            ? 'account'
            : location.hash.endsWith('preferences')
              ? 'preferences'
              : 'profile',
        )
        window.scrollTo(0, 0)
        return
      }
      setSection(undefined)
      const target = routeIssue()
      setReview(target)
      const link = location.hash.startsWith('#review/') ? location.hash : ''
      setReviewLink(link)
      const list = savedList(owner)
      if (link) {
        window.scrollTo(0, 0)
      } else if (list) {
        restoreList(list)
      } else {
        setView(listView())
        if (history.state?.owner != null && history.state.owner !== owner) {
          setRestoredScan(undefined)
          setSource('home')
        }
        reset()
        window.scrollTo(0, 0)
      }
    }
    history.scrollRestoration = 'manual'
    window.addEventListener('popstate', syncRoute)
    return () => window.removeEventListener('popstate', syncRoute)
  }, [routeIssue, owner])
  useEffect(() => {
    if (section || review || unresolved || (home && !discovery.feed && discovery.loading)) return
    const y = restoreY.current
    if (y === undefined) return
    const frame = requestAnimationFrame(() => {
      window.scrollTo(0, y)
      restoreY.current = undefined
    })
    return () => cancelAnimationFrame(frame)
  }, [view, section, review, unresolved, home, discovery.feed, discovery.loading, page, selected])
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
  function go(n?: number) {
    pending.current?.abort()
    setSelected('')
    setExpanded(false)
    if (n === undefined) setOrder([])
    setPage(n ?? 0)
  }
  function reset() {
    setFilters(defaultFilters)
    setQuery('')
    setRepo('')
    go()
  }
  function rememberList(id = selected, results = scan) {
    if (review || section || unresolved || location.hash.startsWith('#review/') || location.hash.startsWith('#space/')) return
    // Evidence can move a pending issue to a different category while opening it.
    const target = discover && results?.issues.find((i) => issueId(i) === id)
    const list: ListState = {
      view, source: mode, trend, tab: target ? category(withTaskEvidence(target, notes)) : tab, feedTab, batch, selected: id, expanded, order, filters, repo, query, sort,
      scanId: discover && results ? recent.remember(results) : undefined,
      page: home && !discovery.feed ? currentPage : page, y: restoreY.current ?? window.scrollY,
    }
    if (discover) homeState.current = list
    history.replaceState({ owner, list }, '')
  }
  // Persist list state in the history entry, never in shareable URLs or other users' local storage.
  const savedFilters = useRef(filters)
  useLayoutEffect(() => {
    if (review || section || unresolved) return
    const save = () => rememberList()
    const immediate = view === 'trends' || savedFilters.current !== filters ||
      (discover && scan && !history.state?.list?.scanId)
    savedFilters.current = filters
    if (immediate) save()
    const timeout = immediate ? undefined : window.setTimeout(save, 160)
    window.addEventListener('pagehide', save)
    return () => {
      window.clearTimeout(timeout)
      window.removeEventListener('pagehide', save)
    }
  }, [view, section, review, unresolved, source, scan, trend, tab, feedTab, batch, selected, expanded, order, filters, repo, query, sort, page])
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
    rememberList()
    const url = new URL(location.href)
    url.hash = v === 'discover' ? '' : v
    if (clear) url.searchParams.delete('demo')
    if (url.href !== location.href || clear) history.pushState(null, '', url)
    setReview(null)
    setReviewLink('')
    setSection(undefined)
    setView(v)
    const before = homeState.current
    if (!clear && v === 'discover' && before && (!discover || review || section || unresolved)) {
      restoreList(before)
    } else {
      restoreY.current = undefined
      reset()
      window.scrollTo(0, 0)
    }
  }
  function switchSource(next: Source) {
    navigate('discover', true)
    homeState.current = null
    setSource(next)
    setDefaultSource(next)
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
  function originFor(i: Issue): Note['via'] {
    if (i.demo) return 'demo'
    const previous = notes[issueId(i)]
    if (previous) return previous.via ?? previous.work?.via
    if (!discover) return undefined
    return scan?.fromTrends ? 'trends' : scan?.query ? 'search' : scan ? 'scan' : 'feed'
  }

  const onStatus: StatusListener = (i, thread) => {
    const key = issueId(i)
    setNotes((prev) => {
      const note = prev[key]
      if (!note?.work) return prev
      const alert = evidenceChanged(note.issue, thread)
      if (!alert) return prev
      const invalid = invalidateEvidence(note, alert, thread)
      if (invalid.work?.evidenceAlert === note.work.evidenceAlert && !note.verified?.length &&
          sameIssue(invalid.issue, note.issue)) return prev
      return { ...prev, [key]: invalid }
    })
    if (review && issueId(review) === key && thread && evidenceChanged(i, thread) === 'changed' &&
        timelinePulls(i, thread).length) {
      void showReview(i, undefined, { reload: 'auto', observed: thread })
    }
  }

  async function showReview(target = issue, change?: Partial<Note>, { via, reload, observed }: {
    via?: Note['via']
    reload?: 'manual' | 'auto' | 'preflight'
    observed?: Thread
  } = {}): Promise<boolean> {
    if (!target) return false
    pending.current?.abort()
    const known = notes[issueId(target)]
    const origin = known?.via ?? known?.work?.via ?? via ?? originFor(target)
    if (
      !reload &&
      target.pending &&
      known?.work &&
      known.issue.prCheck &&
      known.issue.updatedAt === target.updatedAt
    )
      target = known.issue
    let checked = false
    if (target.pending || (!target.demo && (reload || !target.prCheck))) {
      const controller = new AbortController()
      pending.current = controller
      setOpening(reload === 'preflight' ? '' : issueId(target))
      try {
        const i = await api<Issue>(
          'evidence?' + new URLSearchParams({ repo: target.repo, number: String(target.number) }),
          undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        )
        if (controller.signal.aborted) return false
        if (i.pending || !i.prCheck || issueId(i) !== issueId(target) || !Number.isFinite(Date.parse(i.updatedAt)) ||
            ![i.prCheck.open, i.prCheck.timeline].every(s => ['complete', 'limited', 'unavailable'].includes(s)) ||
            (i.prCheck.open === 'complete' && i.prCheck.timeline === 'complete' && !Array.isArray(i.prs)))
          throw Error('核实结果不完整，请刷新后重试。')
        if (Date.parse(i.updatedAt) < Date.parse(target.updatedAt) ||
            (observed && (Date.parse(i.updatedAt) < Date.parse(observed.updatedAt) || timelinePulls(i, observed).length)))
          throw Error('查询结果与最新时间线不一致，请稍后刷新证据。')
        setEvidenceFailure(undefined)
        if (reload) {
          // A background refresh must never navigate, roll back a step or
          // overwrite draft edits made while GitHub was responding.
          const changed = !!observed || !!known?.work?.evidenceAlert || !sameIssue(target, i)
          const failed = i.prCheck.timeline === 'unavailable' || i.prCheck.open === 'unavailable'
          if (changed || failed) {
            update(i, { issue: i, verified: [], work: { evidenceAlert: undefined } })
            toast(failed ? '关联 PR 查询失败，请重新核实。' : '证据有更新，请重新核对。')
          } else if (reload === 'manual') toast('已重新查询，证据没有变化。')
          return !changed && !failed
        }
        target = i
        checked = true
      } catch (err) {
        if (controller.signal.aborted) return false
        const reason = err instanceof Error && err.name !== 'TimeoutError' ? err.message : '请求超时，请稍后重试。'
        setEvidenceFailure({ id: issueId(target), reason })
        if (known?.work && !observed) onStatus(target)
        if (!reload && target.pending && !change) {
          toast('核实暂不可用，已打开原文。提交前请刷新证据。')
        } else {
          toast(reason)
          return false
        }
      } finally {
        if (pending.current === controller) setOpening('')
      }
    }
    const old = notes[issueId(target)]
    let results = scan
    if (!target.demo && scan?.issues.some((i) => issueId(i) === issueId(target))) {
      results = { ...scan, issues: scan.issues.map((i) => (issueId(i) === issueId(target) ? target : i)) }
      setRestoredScan(undefined)
      setLast(results)
    }
    update(target, {
      ...(checked ? { issue: target } : {}),
      ...change,
      work: {
        step: view === 'drafts' && !review ? 0 : (old?.work?.step ?? 0),
        archived: false,
        startedAt: old?.work?.startedAt ?? old?.work?.touched ?? new Date().toISOString(),
        via: origin,
        ...(checked ? { evidenceAlert: undefined } : {}),
        ...change?.work,
        touched: new Date().toISOString(),
      },
    })
    if (review && issueId(review) === issueId(target)) {
      setReview(target)
      window.scrollTo(0, 0)
      return true
    }
    if (!review) {
      setSelected(issueId(target))
      rememberList(issueId(target), results)
    }
    // Browser Back walks task switches. The workspace's list button skips all of them.
    const fromList = history.state?.fromList
    const depth = !review ? 1 : Number.isSafeInteger(fromList) && fromList > 0 ? fromList + 1 : 0
    const link = '#review/' + encodeURIComponent(issueId(target))
    history.pushState({ fromList: depth }, '', link)
    setReviewLink(link)
    setReview(target)
    window.scrollTo(0, 0)
    return true
  }
  function update(i: Issue, patch: Partial<Note>) {
    setNotes((prev) => {
      const next = { ...prev },
        key = issueId(i)
      const previous = prev[key]
      const note = {
        ...previous,
        ...(!i.demo && { activeDays: activeDays(previous?.activeDays) }),
        // Metadata edits (especially bookmarks) never replace evidence.
        issue: previous?.issue ?? i,
        ...patch,
      }
      if (patch.issue && previous && (!sameIssue(previous.issue, patch.issue) || previous.work?.evidenceAlert))
        note.verified = []
      // Merge async results with any edits made while the request was in flight.
      if (patch.work) note.work = { ...prev[key]?.work, ...patch.work }
      if (!note.work && !note.saved && !note.verified?.length && note.draft === undefined) delete next[key]
      else next[key] = note
      return next
    })
  }
  function save(i: Issue) {
    const saved = !notes[issueId(i)]?.saved
    if (!order.length) setOrder(ranked.map(issueId))
    update(i, { saved, via: originFor(i) })
    toast(saved ? '已加入我的收藏' : '已取消收藏')
  }
  function showScan(result: Scan | null) {
    if (result) {
      setRestoredScan(undefined)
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
    setRepoQuery('')
    switchSource(result ? 'scan' : 'demo')
    const rows = result?.issues.map(i => i.pending ? withTaskEvidence(i, notes) : i)
    setTab(statusKeys.find(s => rows?.some(i => category(i) === s)) ?? 'investigate')
    setSort('rank')
    toast(result ? `已载入 ${result.issues.length} 条 Issue` : '已返回演示数据')
  }
  function showResults(result: SearchResult, range?: StarRange) {
    if (window.innerWidth < 1010) setAgentOpen(false)
    showScan({ ...result, repo: '' })
    if (range) setFilters({ ...defaultFilters, ...range })
  }
  function close() {
    setRepoQuery('')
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
            onClick={() => setModal(scan?.query ? 'edit-search' : 'scan')}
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
      <Tooltip />
      <header className="global">
        <div className="wrap navbar">
          <button className="brand" onClick={() => navigate('discover')}>
            <img alt="" width="35" height="35" src="/lens.svg" />
            ContribLens
          </button>
          <nav>
            {views.filter(([key]) => !showcase || key !== 'trends').map(([key, Icon, text]) => (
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
            <IssueAI size={24} />
            Pi 助手
          </button>
          <button className="btn primary scan" onClick={() => { setScanTarget(''); setModal(showcase ? 'tour' : 'scan') }}>
            {showcase ? <Route /> : <ScanLine />}
            {showcase ? '演示指南' : '扫描仓库'}
          </button>
          <span className="divider" />
          <button
            className="personal-nav"
            aria-label="个人空间"
            aria-current={section ? 'page' : undefined}
            onClick={() => personal(data.conflict || (account.local && !account.session) ? 'account' : 'profile')}
            data-tip="个人空间"
          >
            <span>
              {data.displayName || account.session ? (
                Array.from(data.displayName || account.session?.user.login || '')[0]?.toUpperCase()
              ) : (
                <UserRound />
              )}
            </span>
            <div>
              个人空间<small>{account.session ? syncLabel(data, status) : account.local ? '登录 / 注册' : '游客模式'}</small>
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
          rollback={!!conflict.cloud?.rollback}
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
      ) : unresolved ? (
        <main className="wrap">
          <div className="card empty" role="status">
            <ListTodo size={30} />
            <h1>{status === 'syncing' ? '正在同步贡献任务' : '此设备上没有这条贡献记录'}</h1>
            <p>
              {account.session
                ? '请确认使用的是创建任务时的账号。游客记录保存在原浏览器。'
                : '游客记录保存在原浏览器。已同步的任务请使用创建时的账号登录。'}
            </p>
            {external && <p><a href={external} target="_blank" rel="noreferrer">查看 GitHub 原文 ↗</a></p>}
            {account.session ? (
              <button className="btn" disabled={status === 'syncing'} onClick={sync.syncNow}>重新同步</button>
            ) : (
              <button className="btn" onClick={() => personal('account')}>账户与同步</button>
            )}
          </div>
        </main>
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
            committed={sync.committed}
            localCodex={account.localCodex}
            jobToken={account.local && account.localCodex ? account.session?.csrf : undefined}
            cleanupSession={account.local && account.session?.user.id.match(/^\d+$/) ? account.session : undefined}
            onStatus={onStatus}
            key={issueId(review)}
            stale={sync.stale === issueId(review) || conflict?.id === issueId(review)}
            refresh={() => showReview(review, undefined, { reload: 'manual' })}
            recheck={reload => showReview(review, undefined, { reload })}
            refreshing={opening === issueId(review)}
            evidenceFailure={evidenceFailure?.id === issueId(review) ? evidenceFailure.reason : undefined}
            issue={review}
            back={() => {
              const depth = history.state?.fromList
              if (depth > 0 && depth < history.length) history.go(-depth)
              else navigate('discover')
            }}
            note={notes[issueId(review)]}
            update={(patch) => update(review, patch)}
            toggle={() => save(review)}
            toast={toast}
          />
        </Suspense>
      ) : view === 'trends' ? (
        <Suspense fallback={<main className="wrap waiting-feed" role="status">正在载入 GitHub 热榜…</main>}>
          <Trends options={trend} change={setTrend}
            open={(result) => showScan({ ...result, repo: '', fromTrends: true })} />
        </Suspense>
      ) : view === 'progress' ? (
        <Progress
          onStatus={onStatus}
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
            onStatus={(i, status) => setNotes(prev => {
              const key = issueId(i), note = prev[key], pr = note?.work?.pr
              const current = pr?.tracked
              if (!current || current.number !== status.number || staleTracking(current, status) ||
                (current.state === status.state && current.comments === status.comments &&
                  current.updatedAt === status.updatedAt && current.title === status.title)) return prev
              // A background check must not unarchive a task, reset evidence,
              // reorder the list or count as a day of contribution activity.
              return { ...prev, [key]: { ...note, work: { ...note.work, pr: { ...pr, tracked: status } } } }
            })}
            remove={(i) => update(i, { work: undefined, verified: undefined })}
            exit={() => navigate('discover')}
          />
        </Suspense>
      ) : (
        <main className={'wrap discover explorer' + (home ? ' recommended' : '')}>
          <section className="hero">
            <div className="eyebrow">
              <span />
              {discover ? 'ISSUE EXPLORER' : view === 'saved' ? 'BOOKMARKS' : 'DRAFTS'}
            </div>
            {home && !showcase ? <DiscoverCover onIssues={showResults} onRepos={q => {
              setRepoQuery(q)
              setModal('repos')
            }} /> : <h1>
              {discover
                ? scan?.query
                  ? 'GitHub 搜索结果'
                  : '发现开源机会'
                : view === 'saved'
                  ? '我的收藏'
                  : '草稿箱'}
            </h1>}
            <div className="stats">
              {home && (
                <>
                  {!!discovery.feed && <span className="repo-total">{repos.length} 个仓库</span>}
                  {discovery.feed && (
                    <span>
                      {discovery.cached || discovery.feed.stale ? '缓存于 ' : '更新于 '}
                      {timeText(discovery.feed.fetchedAt)}
                      {discovery.feed.refreshing && !discovery.error ? ' · 正在补全' : discovery.feed.partial && ' · 部分结果'}
                    </span>
                  )}
                  <button
                    className="icon"
                    data-tip="刷新 GitHub 推荐"
                    aria-label="刷新 GitHub 推荐"
                    disabled={discovery.loading}
                    onClick={discovery.refresh}
                  >
                    <RefreshCw size={15} className={discovery.loading ? 'spinning' : ''} />
                  </button>
                  {discovery.pending && <button className="text-btn feed-apply" onClick={() => {
                    go()
                    discovery.accept()
                  }}>查看新推荐</button>}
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
                    onClick={() => setModal('edit-search')}
                    data-tip={scan.query}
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
                  <b className="scan-name" data-tip={scan.repo}>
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
                {scan?.fromTrends && (
                  <button className="btn" onClick={() => navigate('trends')}><TrendingUp />返回热榜</button>
                )}
                {home && <button className="btn board-fold" aria-expanded={!folded} onClick={() => fold(!folded)}>
                  <PanelsTopLeft />{folded ? '展开看板' : '收起看板'}
                </button>}
                {home && <button className="btn news-jump" onClick={() => {
                  const news = document.getElementById('news-desk')
                  news?.focus({ preventScroll: true })
                  news?.scrollIntoView({ block: 'start' })
                }}>资讯 ↓</button>}
                <button className="btn browse-repos" onClick={() => setModal('repos')}><Search />搜索仓库</button>
                {home ? (
                  <button className="btn" onClick={shuffle} disabled={ranked.length < 2} data-tip="重排当前推荐，优先显示本页以外的 Issue">
                    <Shuffle />
                    换一批
                  </button>
                ) : (
                  <button className="btn" onClick={() => switchSource('home')}>
                    <Compass />
                    返回推荐
                  </button>
                )}
                {mode !== 'demo' && !scan?.fromTrends && (
                  <button className="btn" onClick={() => switchSource('demo')}>
                    <GraduationCap />
                    演示练习
                  </button>
                )}
              </div>
            )}
          </section>
          {home && <Dashboard key={discovery.language} feed={discovery.heatFeed} language={discovery.language}
            notes={notes} folded={folded} />}
          {home && discovery.error && discovery.feed && (
            <p className="feed-notice">本次刷新失败，保留上次结果。{discovery.error}</p>
          )}
          {home && !discovery.error && discovery.feed?.stale && !discovery.feed.refreshing &&
            <p className="feed-notice" role="status">部分来源未能更新，暂时显示上次获取的推荐。</p>}
          <div className="toolbar">
            {home ? (
              <div className="tabs feed-tabs" role="group" aria-label="当前推荐中的 Issue，可同时匹配多个标签">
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
                    <b data-tip={code === 'all' ? '当前筛选范围内的 Issue' : '本批匹配标签的 Issue，可与其他分类重叠'}>
                      {!discovery.feed && discovery.loading ? '–' : matches.filter(filter).length}
                    </b>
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
          {needStars && (
            <div className="star-status" role="status">
              <span>
                {byStars && <strong>Star {filters.minStars || '0'} – {filters.maxStars || '不限'}</strong>}
                {stars.loading ? '正在核实仓库 Star 数…' :
                  stars.missing ? `${stars.missing} 个仓库的 Star 数未知，${byStars ? '已从筛选结果中排除' : '排在末尾'}。${stars.error}` :
                  collection.some((i) => i.demo) ? '演示仓库使用示例 Star 数。' : '按已载入仓库的 Star 数统计。'}
              </span>
              {!!stars.missing && <button className="text-btn" onClick={stars.retry}>重试</button>}
              <button className="text-btn" onClick={() => {
                setFilters({ ...filters, minStars: '', maxStars: '' })
                if (sort === 'stars') setSort(home ? 'mixed' : 'rank')
                go()
              }}>清除 Star 条件</button>
            </div>
          )}
          {stars.loading ? null : issue ? (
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
                expanded={expanded && selectedIndex >= 0}
                select={(i, expand) => {
                  pending.current?.abort()
                  setExpanded(expand)
                  setSelected(issueId(i))
                  if (!order.length) setOrder(ranked.map(issueId))
                }}
                save={save}
                repo={repo}
                setRepo={(r) => {
                  setRepo(r)
                  go()
                }}
                repos={repos}
                canSortStars={canSortStars}
                sort={listSort}
                setSort={(s) => {
                  setSort(s)
                  go()
                }}
                open={() => showReview()}
                drafts={view === 'drafts'}
              >
                <IssueDetail
                  profile={profile}
                  onRead={home && selectedIndex < 0 ? () => setSelected(issueId(issue)) : undefined}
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
          {home && !showcase && <NewsDesk />}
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
            key={data.sharing ? 'cloud' : 'local'}
            conversation={data.conversation('overview')}
            getConversation={data.conversation}
            sessionIssues={allIssues}
            notes={notes}
            chatKeys={data.chatKeys}
            focus={{
              issue: focus,
              note: focus ? notes[issueId(focus)] : undefined,
              profile,
              skills,
              issues:
                view === 'trends' ? [] : view === 'records' || view === 'progress'
                  ? Object.values(notes)
                      .filter((n) => n.work)
                      .map((n) => n.issue)
                  : ranked,
              workspace: !!review,
            }}
            close={() => setAgentOpen(false)}
            open={async (target, change, via) => {
              if (!(await showReview(target, change, { via }))) return false
              if (change && !(await sync.committed(issueId(target)))) {
                toast('本地写入未完成，请检查存储空间或解决版本冲突。')
                return false
              }
              if (window.innerWidth < 1010) setAgentOpen(false)
              return true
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
      {(modal === 'search' || modal === 'edit-search') && (
        <GitHubSearch
          skills={skills}
          close={close}
          onResult={(result, range) => {
            showResults(result, range)
            if (modal === 'edit-search') setQuery(query)
          }}
          initial={modal === 'edit-search' ? scan?.query ?? '' : query}
          initialStars={modal === 'edit-search' ? { minStars: filters.minStars, maxStars: filters.maxStars } : undefined}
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
      {modal === 'repos' && <RepoSearch initialQuery={repoQuery} close={close} onResult={showResults}
        scan={name => { setScanTarget(name); setModal('scan') }} />}
      {modal === 'scan' && (
        <ScanDialog
          initial={scanTarget}
          find={() => setModal('repos')}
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
