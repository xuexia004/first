import type { Issue, PullReference } from './types'

// Issue timelines also include PRs in downstream repositories.
export function externalRepo(issue: Issue, pr: PullReference) {
  const repo = pr.url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/i)?.[1]
  return repo && repo.toLowerCase() !== issue.repo.toLowerCase() ? repo : ''
}

export function pullLabel(issue: Issue, pr: PullReference) {
  return externalRepo(issue, pr) + '#' + pr.number
}

function normalize(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
}

function labelsOf(issue: Issue) {
  return issue.labels.map((label) =>
    normalize(label).replace(/^(?:type|kind|area|status|language)\s*[:/]\s*/, ''),
  )
}

// A v0.1 snapshot may have an empty timeline without ever checking open PRs.
export function prStatus(issue: Issue) {
  if (issue.prs?.length) return issue.prs.every(pr => externalRepo(issue, pr)) ? 'external' : 'linked'
  if (issue.pending) return 'pending'
  if (issue.possiblePrs?.length) return 'similar'
  const checked = issue.prCheck?.open === 'complete' && issue.prCheck.timeline === 'complete'
  if (!issue.prs || (!issue.demo && !checked)) return 'unknown'
  return 'clear'
}

export function category(issue: Issue): 'investigate' | 'discuss' | 'active' {
  const prs = prStatus(issue)
  if (issue.assignees.length || prs === 'linked') return 'active'
  if (prs === 'unknown' || prs === 'similar' || prs === 'external') return 'discuss'
  const needsDiscussion = labelsOf(issue).some(
    (label) =>
      label === 'discussion' || label === 'needs discussion' || (!issue.demo && label === 'question'),
  )
  return needsDiscussion ? 'discuss' : 'investigate'
}

const taskTypes = [
  ['文档', 'docs', 'doc', 'documentation'],
  ['测试', 'test', 'tests', 'testing'],
  ['修复', 'bug', 'bugfix', 'fix'],
  ['功能', 'enhancement', 'feature', 'feature request'],
  ['重构', 'refactor', 'refactoring'],
  ['无障碍', 'accessibility', 'a11y'],
  ['设计', 'design', 'ui', 'ux'],
]

export type MatchProfile = {
  experience?: 'any' | 'beginner' | 'intermediate' | 'advanced'
  timeBudget?: 'any' | 'short' | 'medium' | 'long'
  favorites?: Set<string>
  now?: number
}

// Keep the relevance score separate from availability. A strong match can
// still have an assignee or a PR, and that evidence always wins in category().
export function scoreParts(
  issue: Issue,
  skills: string[] = ['Python', 'TypeScript', '文档'],
  profile: MatchProfile = {},
): { label: string; points: number; hint: string }[] {
  const labels = labelsOf(issue)
  const selected = new Set(skills.map(normalize).filter(Boolean))
  const languageMatch = selected.has(normalize(issue.language))
  const taggedMatch = issue.labels.find(
    (_, i) => selected.has(labels[i]) && !taskTypes.some((aliases) => aliases.includes(labels[i])),
  )
  // A cross-repository result may not yet have repository metadata.
  // Keep an explicit text match weaker than a confirmed language or label.
  const title = normalize(issue.title + ' ' + issue.repo)
  const keyword = skills.find((skill) => {
    const word = normalize(skill)
    if (word.length < 2 || taskTypes.some((aliases) => aliases.includes(word))) return false
    return (' ' + title.replace(/[/.():,]/g, ' ') + ' ').includes(' ' + word + ' ')
  })

  const types = taskTypes.filter((aliases) => aliases.some((alias) => labels.includes(alias)))
  const matches = types.filter((aliases) => aliases.some((alias) => selected.has(alias)))
  const beginner = labels.some((label) =>
    ['good first issue', 'beginner', 'beginner friendly'].includes(label),
  )
  const helpWanted = labels.includes('help wanted')

  const hard = labels.some((l) => /\b(advanced|complex|expert|hard|major|large)\b/.test(l))
  const small =
    !hard &&
    (labels.some((l) => /\b(quick|easy|small|typo|trivial)\b/.test(l)) ||
      /\b(typo|spelling|broken link)\b/i.test(issue.title) ||
      (beginner && types.some((t) => t[0] === '文档')))
  const exp = profile.experience || 'any'
  const level = hard ? '较复杂' : beginner ? '新手友好' : helpWanted ? '欢迎协助' : '未标难度'
  const suitability =
    exp === 'advanced'
      ? hard
        ? 16
        : beginner
          ? 9
          : 12
      : exp === 'intermediate'
        ? hard
          ? 10
          : beginner
            ? 13
            : 15
        : beginner && !hard
          ? 16
          : hard && exp === 'beginner'
            ? 2
            : helpWanted
              ? 12
              : 8
  const scope = small ? '较小' : hard ? '较大' : '待评估'
  const budget = profile.timeBudget || 'any'
  const effort =
    budget === 'short'
      ? small
        ? 12
        : hard
          ? 0
          : 4
      : budget === 'medium'
        ? small
          ? 12
          : hard
            ? 5
            : 9
        : budget === 'long'
          ? hard
            ? 12
            : 10
          : small
            ? 10
            : 8
  const date = Date.parse(issue.updatedAt)
  const days = Math.max(0, Math.floor(((profile.now ?? Date.now()) - date) / 86400000))
  const favored = profile.favorites?.has(issue.repo.toLowerCase())
  const recent = !issue.demo && Number.isFinite(days)
  const tech = languageMatch ? issue.language : (taggedMatch ?? keyword)
  const hint = '匹配度与负责人、关联 PR 独立计算。'
  return [
    {
      label: tech ? tech + (languageMatch || taggedMatch ? ' 匹配' : ' 关键词') : issue.language ? '技术栈未匹配' : '仓库语言待核实',
      points: languageMatch || taggedMatch ? 30 : keyword ? 18 : 0,
      hint: '技术栈 30 分，按仓库语言或标签匹配。仅命中标题或仓库名计 18 分。',
    },
    {
      label: matches.length
        ? matches.map((t) => t[0]).join('、') + '方向匹配'
        : types.length
          ? types[0][0] + '任务'
          : '类型未标注',
      points: matches.length > 1 ? 22 : matches.length ? 19 : types.length ? 7 : 0,
      hint: '贡献方向 22 分，根据偏好与任务标签匹配。' + hint,
    },
    { label: level, points: suitability, hint: '经验匹配 16 分，根据参与经验与任务难度标签估计。' },
    {
      label: '范围' + scope,
      points: effort,
      hint: '时间匹配 12 分，根据可投入时间和标题、标签估计范围。实际工时需核实。',
    },
    {
      label: favored ? '已收藏过该仓库的任务' : '尚未收藏该仓库任务',
      points: favored ? 10 : 0,
      hint: '仓库偏好 10 分，来自你收藏过的 Issue。',
    },
    {
      label: recent ? (days ? days + ' 天前更新' : '今天更新') : '静态样例',
      points: recent ? (days <= 1 ? 10 : days <= 7 ? 8 : days <= 30 ? 6 : days <= 90 ? 3 : 1) : 0,
      hint: '活跃度 10 分，按 Issue 的实际更新时间计算，演示数据不计分。',
    },
  ]
}

export function draftText(issue: Issue): string {
  const status = category(issue)
  const title = issue.title.replace(/\s+/g, ' ').trim()
  const suggestion = issue.suggestion
    ?.replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
  const offer = `I can ${suggestion || `take a closer look at “${title}” and share my findings`}.`

  if (status === 'active') {
    return [
      'Hi! I’d like to avoid duplicating work on this issue.',
      offer,
      'Would that complement the existing work, or would it be better to hold off?',
    ].join('\n\n')
  }

  return [
    'Hi! I’m interested in helping with this issue.',
    offer,
    status === 'discuss'
      ? 'Could you clarify the preferred approach and whether anyone is already working on it?'
      : 'Would that be useful, and is anyone already working on it?',
  ].join('\n\n')
}
