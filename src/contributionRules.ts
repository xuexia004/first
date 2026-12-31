export type GuideFile = {
  kind: 'guide' | 'template'
  path: string
  url: string
  sha: string
  content: string
  truncated: boolean
}
export type Guidelines = {
  repo: string
  ref: string
  status: 'ready' | 'missing' | 'partial' | 'unavailable'
  files: GuideFile[]
  reason?: string
  retryAfter?: number
  stale?: boolean
  fetchedAt?: number
}

type Topic = { label: string; pattern: RegExp; important?: boolean; checklist?: boolean }

// Match explicit passages, not a model verdict. The linked lines are authoritative.
const topics: Topic[] = [
  { label: '核对外部投稿限制', important: true,
    pattern: /(?:not|no longer|don't|doesn’t|doesn't) (?:currently )?accept(?:ing)? (?:external |outside |new |code )?(?:contributions|pull requests|prs)\b|不(?:再)?接受(?:外部)?(?:贡献|提交)/i },
  { label: '核对 AI 使用限制与人工审阅要求', important: true,
    pattern: /(?:purely|unsupervised|fully) agentic|unattended (?:AI|automation)|\b(?:AI|LLM)\b.{0,65}(?:will be closed|not accepted|not allowed|prohibited|must not|human review)|(?:do not|don’t|no|ban|reject|not accept).{0,40}\b(?:AI|LLM)[- ](?:generated|assisted)|(?:禁止|不得).{0,18}(?:AI|大模型)/i },
  { label: '核对 AI 工具署名或披露方式', important: true,
    pattern: /(?:disclos\w*|credit|attribut\w*|declare|acknowledge).{0,50}\b(?:AI|LLM)\b|\b(?:AI|LLM)\b.{0,80}(?:disclos\w*|declar\w*|credit|attribut\w*|co-authored-by|披露|声明|署名)/i },
  { label: '确认认领或事先讨论流程',
    pattern: /without being assigned|must be assigned|requires? (?:an )?assignment|add a comment to that effect|(?:before|first).{0,38}(?:open|discuss|claim).{0,22}issue|需先.{0,8}(?:指派|认领|讨论)/i },
  { label: '核对贡献者协议与签署要求', pattern: /contributor licen[cs]e agreement|developer certificate of origin|\b(?:CLA|DCO)\b|signed-off-by|贡献者协议/i },
  { label: '核对文档与示例要求', checklist: true, pattern: /(?:include|provide|add|update) (?:the |new )?(?:docs|documentation)\b|补充文档|更新文档/i },
  { label: '检查是否要附变更记录', checklist: true, pattern: /\b(?:changelog|change log|news fragment|towncrier|release note)s?\b|变更日志|更新日志/i },
  { label: '核对新增或更新测试的要求', checklist: true, pattern: /(?:add|update|include|write) (?:the |new |regression |existing )?tests?\b|补充测试|新增测试/i },
  { label: '查看本地检查命令', pattern: /\b(?:tox|nox|pre-commit|npm test|pnpm test|make test|cargo test|go test)\b|(?:python -m |run |^\s*\$ )pytest\b|run (?:the )?tests?\b|运行测试/i },
  { label: '核对提交格式', checklist: true, pattern: /conventional commits?|commit message|co-authored-by|assisted-by|提交信息|提交格式/i },
  { label: '核对贡献者名单', checklist: true, pattern: /add yourself to .{0,20}\bAUTHORS\b|更新贡献者名单/i },
]

export type GuideHit = { label: string; path: string; line: number; end: number; quote: string; important: boolean }

export type Checklist = {
  repo: string; ref: string; provider: string; model: string; partial: boolean
  items: { stage: string; text: string; path: string; line: number }[]
}

// Keep unchecked input and UI-only completion flags out of the task, including after local storage edits.
export function checkedList(policy: Guidelines, list?: Checklist): Checklist | undefined {
  if (!list || typeof list.repo !== 'string' || list.repo.toLowerCase() !== policy.repo.toLowerCase() ||
      list.ref !== policy.ref || typeof list.provider !== 'string' || typeof list.model !== 'string' ||
      !Array.isArray(list.items) || !list.items.length || list.items.length > 16) return
  const lengths = new Map(policy.files.map(f => [f.path, f.content.split('\n').length]))
  if (!list.items.every(i => i && ['参与限制', '开始前', '开发', '验证', '提交'].includes(i.stage) &&
    typeof i.text === 'string' && /[\u4e00-\u9fff]/.test(i.text) && i.text.length <= 360 &&
    Number.isInteger(i.line) && i.line > 0 && i.line <= (lengths.get(i.path) ?? 0))) return
  const uncited = policy.files.some(f => !list.items.some(item => item.path === f.path))
  return { repo: policy.repo, ref: policy.ref, provider: list.provider, model: list.model,
    partial: !!list.partial || uncited || policy.status !== 'ready' || policy.files.some(f => f.truncated),
    items: list.items.map(({ stage, text, path, line }) => ({ stage, text, path, line })) }
}

export function guidance(files: GuideFile[]): GuideHit[] {
  const hits = new Map<string, GuideHit>()
  for (const file of files) {
    const lines = file.content.split(/\r?\n/)
    const clean = lines.map(line => line.replace(/[*_\x60]/g, '').trim())
    for (const topic of topics) {
      const previous = hits.get(topic.label)
      if (previous && !(topic.checklist && file.kind === 'template' &&
        files.some(f => f.path === previous.path && f.kind === 'guide'))) continue
      const index = clean.findIndex((s, i) => s && (topic.pattern.test(s) ||
        (!!clean[i + 1] && !topic.pattern.test(clean[i + 1]) && topic.pattern.test(s + ' ' + clean[i + 1]))))
      if (index < 0) continue
      // A checklist may be conditional, e.g. "Unless your change is trivial ...".
      // Include that paragraph but don't pull unrelated checkboxes into the quote.
      let start = index, end = index + 1
      if (file.kind === 'template') {
        let prior = index - 1
        while (prior >= 0 && !clean[prior]) prior--
        if (prior >= 0 && /^(?:unless\b|if\b|except\b|when\b|如果|除非|若)/i.test(clean[prior]))
          start = prior
      }
      while (end < index + 6 && lines[end]?.trim() && !/^[-*]\s*\[[ x]\]/i.test(lines[end].trim())) end++
      const passage = lines.slice(start, end).join('\n').trim()
      hits.set(topic.label, { label: topic.label, path: file.path, line: start + 1, end,
        important: !!topic.important, quote: passage.length > 550 ? passage.slice(0, 550) + '…' : passage })
    }
  }
  return topics.flatMap(topic => hits.get(topic.label) ?? [])
}

export function policyForTask(repo: string, ref: string, policy?: Guidelines, list?: Checklist) {
  if (!policy || policy.repo.toLowerCase() !== repo.toLowerCase() || policy.ref !== ref)
    return { status: 'unavailable' as const, files: [], checks: [] }
  return {
    status: policy.status,
    checklist: checkedList(policy, list),
    files: policy.files.map(({ kind, path, truncated }) => ({ kind, path, truncated })),
    checks: guidance(policy.files).map(({ label, path, line, end }) => ({ label, path, line, end })),
  }
}
