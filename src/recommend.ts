import type { Issue } from './types'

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
  if (issue.prs?.length) return 'linked'
  if (issue.pending) return 'pending'
  if (issue.possiblePrs?.length) return 'similar'
  const checked = issue.prCheck?.open === 'complete' && issue.prCheck.timeline === 'complete'
  if (!issue.prs || (!issue.demo && !checked)) return 'unknown'
  return 'clear'
}

export function category(issue: Issue): 'investigate' | 'discuss' | 'active' {
  const prs = prStatus(issue)
  if (issue.assignees.length || prs === 'linked') return 'active'
  if (prs === 'unknown' || prs === 'similar') return 'discuss'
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

// Keep the relevance score separate from availability. A strong match can
// still have an assignee or a PR, and that evidence always wins in category().
export function scoreParts(
  issue: Issue,
  skills: string[] = ['Python', 'TypeScript', '文档'],
): { label: string; points: number }[] {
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

  return [
    {
      label: languageMatch
        ? `${issue.language} 匹配`
        : taggedMatch
          ? `${taggedMatch} 匹配`
          : keyword
            ? keyword + ' 关键词'
            : '技术栈未匹配',
      points: languageMatch || taggedMatch ? 40 : keyword ? 24 : 0,
    },
    {
      label: matches.length
        ? `${matches.map((type) => type[0]).join('、')}方向匹配`
        : types.length
          ? `${types[0][0]}任务`
          : '任务类型未标注',
      points: matches.length >= 2 ? 30 : matches.length === 1 ? 22 : types.length ? 12 : 0,
    },
    {
      label: beginner ? '新手友好' : helpWanted ? '欢迎协助' : '未标注参与指引',
      points: beginner ? 30 : helpWanted ? 20 : 0,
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
