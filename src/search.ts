import type { Issue } from './types'

export type SearchResult = {
  query: string
  issues: Issue[]
  scannedAt: string
  total: number
  incomplete: boolean
}

export const languages = [
  'Python',
  'TypeScript',
  'JavaScript',
  'Rust',
  'Go',
  'Java',
  'C++',
  'C',
  'C#',
  'Kotlin',
  'Swift',
  'PHP',
  'Ruby',
  'Dart',
  'Scala',
  'Shell',
  'HTML',
  'CSS',
  'Vue',
  'Lua',
  'Elixir',
]

export const directions = [
  ['文档', 'documentation', 'docs', 'doc'],
  ['测试', 'testing', 'test', 'tests'],
  ['修复', 'bug', 'bugs', 'bugfix', 'fix', '缺陷'],
  ['重构', 'refactor', 'refactoring'],
  ['功能', 'enhancement', 'feature', 'features'],
  ['设计', 'design'],
  ['无障碍', 'accessibility', 'a11y'],
]

const beginner = 'label:"good first issue"'
const language = (s: string) => languages.find((v) => v.toLowerCase() === s.toLowerCase())
const direction = (s: string) => directions.find((d) => d.includes(s.toLowerCase()))?.[1]
const tag = (s: string) => 'label:' + (/\s/.test(s) ? '"' + s + '"' : s)

// Use one language and one task label for retrieval. All preferences still contribute to ranking.
export function personalQuery(skills: string[]) {
  const values = skills.map((s) => s.trim()).filter(Boolean)
  const lang = values.map(language).find(Boolean)
  const label =
    values.map(direction).find(Boolean) ??
    values.find((s) => !language(s) && /^[\p{L}\p{N} _+.#-]{1,35}$/u.test(s))
  return [lang && 'language:' + lang, label ? tag(label) : beginner, 'no:assignee']
    .filter(Boolean)
    .join(' ')
}

export function issueQuery(text: string, skills: string[]) {
  const input = text
    .trim()
    .replace(
      /^(?:(?:请|麻烦|帮我|给我|我想|想要|在|去|搜索|搜一下|查找|找找|找|推荐|一下|几个|一些|一个|github\b(?:\s*上)?|search\b|find\b|on\b|for\b)\s*)+[:：]?\s*/i,
      '',
    )
  // A fully specified GitHub query is authoritative, including exclusions and quoted terms.
  if (/(?:^|\s)-?[a-z][a-z-]*:\S/i.test(input) || input.includes('"')) return input
  const profile = /偏好|个性化|适合我|我的技术栈|为我推荐/i.test(input)
  const words =
    input
      .replace(
        /(?:根据|按照|按)?(?:我的)?(?:推荐偏好|偏好|技术栈)|个性化|适合我|为我推荐|推荐|几个|一些|一个|公开的?/g,
        ' ',
      )
      .replace(
        /(?:适合)?(?:新手|初学者|入门|好上手)(?:友好)?|good first issue|beginner(?:-friendly)?/gi,
        ' 新手 ',
      )
      .replace(/未指派|未分配|无人负责|没人认领|未认领|unassigned/gi, ' 未指派 ')
      .replace(/相关的?|开源任务|贡献机会|的问题|的(?=\s|$)|[，。？！、]/g, ' ')
      .replace(/([\u3400-\u9fff])(?=[a-z])/gi, '$1 ')
      .replace(/([a-z+#])(?=[\u3400-\u9fff])/gi, '$1 ')
      .match(/\S+/g) ?? []
  const terms = new Set<string>()
  let lang: string | undefined
  for (const word of words) {
    if (/^(issues?|github|的|在|搜索|问题|任务|找项目|贡献|开源|适合|a|an|some|for|please)$/i.test(word))
      continue
    const label = direction(word)
    const match = language(word)
    if (word === '新手') terms.add(beginner)
    else if (word === '未指派') terms.add('no:assignee')
    else if (match && !lang) lang = match
    else terms.add(label ? tag(label) : word)
  }
  if (!lang && !terms.size) return personalQuery(skills)
  if (profile) {
    const preferred = splitQuery(personalQuery(skills))
    lang ??= preferred.lang
    if (preferred.task && ![...terms].some((s) => s.startsWith('label:'))) terms.add(tag(preferred.task))
    terms.add('no:assignee')
  }
  if (lang) terms.add('language:' + lang)
  return [...terms].join(' ')
}

// Extract only controls we can represent. Leave other GitHub syntax in the editable input.
export function splitQuery(query: string) {
  let lang = '',
    task = '',
    easy = false,
    free = false
  if (/[()\\]|\b(?:AND|OR|NOT)\b/.test(query) || query.split('"').length % 2 === 0)
    return { text: query, lang, task, easy, free }
  const words: string[] = []
  for (const token of query.match(/(?:[^\s"]|"[^"]*")+/g) ?? []) {
    const found = /^language:"?([^"]+)"?$/i.exec(token)
    const match = found && language(found[1])
    const label = directions.find((d) => tag(d[1]) === token)?.[1]
    if (match && !lang) lang = match
    else if (label && !task) task = label
    else if (token === beginner) easy = true
    else if (token === 'no:assignee') free = true
    else words.push(token)
  }
  return { text: words.join(' '), lang, task, easy, free }
}

export function joinQuery({ text, lang, task, easy, free }: ReturnType<typeof splitQuery>) {
  const query = text.trim()
  const parts = [
    query,
    lang && !/(?:^|\s)language:/i.test(query) && 'language:' + lang,
    task && tag(task),
    easy && beginner,
    free && 'no:assignee',
  ]
  return parts.filter((s, i) => s && (i === 0 || !(' ' + query + ' ').includes(' ' + s + ' '))).join(' ')
}

export function validRepository(value: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(value)
}

export async function searchIssues(query: string, signal?: AbortSignal): Promise<SearchResult> {
  if (import.meta.env?.MODE === 'showcase')
    throw Error('演示版只提供示例数据。可在列表中筛选，或让 Pi「推荐当前列表前 3 条」。')
  const q = query.trim()
  if (!q) throw Error('请输入关键词或选择筛选条件。')
  if (q.length > 256) throw Error('搜索条件总长度不能超过 256 个字符。')
  if (/[\p{Cc}\p{Cf}]/u.test(q)) throw Error('搜索条件包含不可见控制字符，请删除后再试。')
  // Ignore text inside quoted phrases. Parentheses may delimit grouped GitHub qualifiers.
  for (const match of q.matchAll(/"(?:\\.|[^"\\])*"|(?:^|[\s(])-?repo:(?:"([^"]*)"|([^\s()]*))/gi)) {
    const repo = match[1] ?? match[2]
    if (repo !== undefined && !validRepository(repo)) throw Error('请按 repo:owner/repo 格式限定仓库。')
  }
  const timeout = AbortSignal.timeout(35000)
  const guard = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const res = await fetch('/api/search?' + new URLSearchParams({ q }), { signal: guard })
    if (res.status === 401) throw Error('站点访问已过期，请刷新页面并重新登录后重试。')
    const data = await res.json()
    guard.throwIfAborted()
    if (!res.ok || !Array.isArray(data?.issues)) throw Error(data?.error || '无法获取搜索结果。')
    return data
  } catch (err) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw Error('搜索超时，请稍后重试。')
    if (err instanceof TypeError || err instanceof SyntaxError)
      throw Error('搜索服务暂时不可用，请稍后重试。')
    throw err
  }
}
