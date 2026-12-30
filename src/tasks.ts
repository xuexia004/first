import { sourceRequest } from './sourceRequest'
import { sourceIndex } from './sourceIndex'
import type { Issue } from './types'
import type { Note } from './model'
import { assignees, pullRequests, score, excerpt } from './model'
import { category, prStatus, scoreParts, draftText, type MatchProfile } from './recommend'
import { searchIssues, issueQuery, personalQuery, type SearchResult } from './search'
import {
  api,
  changeTracking,
  composePR,
  evidenceNotice,
  generatePR,
  prReminder,
  progress,
  stages,
  states,
  checkFile,
  modifiedFiles,
  workFiles,
  switchFile,
  type Context,
  type Example,
  type Source,
  type Stage,
  type Tracked,
  type Work,
} from './workflow'
import type { Task, Planner } from './pi'

export type Focus = {
  profile?: MatchProfile
  issue?: Issue
  note?: Note
  skills: string[]
  issues: Issue[]
  workspace: boolean
}
export type Preview = {
  label: string
  confirmMessage?: string
  text?: string
  chinese?: string
  change: Partial<Note>
}
export type Findings = {
  issue?: Issue
  ranked?: Issue[]
  search?: SearchResult
  preview?: Preview
  next?: Stage
  source?: { url: string; line: number }
}

export function requestEvidence(i: Issue, signal?: AbortSignal) {
  return api<Issue>(
    'evidence?' + new URLSearchParams({ repo: i.repo, number: String(i.number) }),
    undefined,
    signal,
  )
}

function reasons(i: Issue, skills: string[], profile?: MatchProfile) {
  return (
    scoreParts(i, skills, profile)
      .filter((p) => p.points)
      .map((p) => p.label)
      .join('、') || '没有匹配的偏好标签'
  )
}

const demoPlan = ['inspect_issue', 'find_source', 'suggest_patch', 'check_patch']
export function guidedPlan(text: string) {
  if (/\bfind_source\b/.test(text) && !/suggest_patch|prepare_pr/.test(text)) return ['find_source']
  if (/演练|走完|全流程|一键|跑通/.test(text)) return demoPlan
  if (
    /搜索|帮我找|查找.*issue|搜一下|^搜|找.*(任务|issue)|推荐.+(?:新手|入门|未指派|文档|修复|测试|github|python|typescript|rust|javascript|java|golang)|根据偏好推荐|按偏好|language:|label:|repo:|^find |^search /i.test(
      text,
    ) &&
    !/找.*(?:源码|文件|代码)|搜.*(?:源码|文件|代码)/.test(text)
  )
    return ['search_issues']
  if (/推荐|挑选|筛选|排名|top\s*3|匹配度/i.test(text)) return ['rank_issues']
  if (/跟进|进展|PR.*状态|状态.*PR|合并|评审回复/i.test(text)) return ['track_pr']
  if (/\bPR\b|提交说明|合并请求|pull request/i.test(text) && !/关联|重复|已有/.test(text))
    return ['prepare_pr']
  if (/留言|联系|维护者|沟通|回复|英文|comment/i.test(text)) return ['draft_reply']
  if (/检查|回归|验证|审查|测试|复现|diff|test/i.test(text) && !/重复|负责人|有人|已有/.test(text))
    return ['check_patch']
  if (/修复|改动|补丁|修改|patch|fix/i.test(text)) return ['suggest_patch', 'check_patch']
  if (/调查|定位|源码|代码|文件|source/i.test(text)) return ['find_source']
  if (
    /分析|适合|难度|关联|已有|负责人|核对|重复|有人|讨论|风险|解读|理解|可做|概括|总结|评估|issue/i.test(
      text,
    )
  )
    return ['inspect_issue']
  if (/进度|下一步|接下来|怎么|计划|next|开始|还差/i.test(text)) return ['next_step']
  return []
}

export function apiPlanner(focus: Focus, provider: string): Planner {
  const { issue: i, skills, note } = focus
  const work = note?.work ?? {}
  // Exclude file contents, raw test logs, PR notes, and drafts from chat.
  const context = JSON.stringify({
    skills,
    issue: i && {
      repo: i.repo,
      number: i.number,
      demo: !!i.demo,
      title: i.title,
      body: i.body.slice(0, 2400),
      labels: i.labels,
      assignees: i.assignees,
      prStatus: prStatus(i),
      prCheck: i.prCheck,
      prs: i.prs?.slice(0, 4),
      titleMatchesOnly: i.possiblePrs,
      discussion: i.discussion?.map((d) => d.body.slice(0, 350)),
    },
    stage: stages[work.step ?? 0],
    evidenceAlert: i && evidenceNotice(i, work),
    done: i && progress(work, note?.verified ?? [], i),
    path: work.path,
    summary: work.summary?.slice(0, 800),
    checks: work.check?.checks.map((c) => ({ name: c.name, passed: c.passed })),
    outcome: work.outcome,
    pr: work.pr?.tracked?.state,
  }).slice(0, 10000)
  return (messages, tools, signal) =>
    api('agent', { messages, context, tools, provider }, AbortSignal.any([signal, AbortSignal.timeout(88000)]))
}

export function contributionTools(
  focus: Focus,
  text: string,
  findings: Findings,
  provider?: string,
): Task[] {
  const { skills, issues, note } = focus
  const work = note?.work ?? {}
  let edited: string | undefined
  let candidate: Work | undefined
  let summary = work.summary
  findings.issue = focus.issue
  const issue = () => {
    if (!findings.issue) throw Error('请在列表中选一条 Issue，或先搜索一个感兴趣的方向。')
    return findings.issue
  }
  const readIssue = async (signal: AbortSignal) => {
    const i = issue()
    if (work.evidenceAlert) throw Error(evidenceNotice(i, work))
    if (i.pending || (!i.demo && !i.prCheck)) findings.issue = await requestEvidence(i, signal)
    return issue()
  }
  const rank = (list: Issue[]) => {
    const options = list
      .filter((i) => {
        const status = prStatus(i)
        return !i.assignees.length && (status === 'clear' || status === 'pending')
      })
      .sort((a, b) => score(b, skills, focus.profile) - score(a, skills, focus.profile))
    findings.ranked = options.slice(0, 3)
    if (!options.length) return '当前没有可推荐的候选项。可尝试放宽搜索条件或更换贡献方向。'
    return (
      '按你的偏好从 ' +
      list.length +
      ' 条中选出 ' +
      findings.ranked.length +
      ' 条，已排除有负责人、已知关联 PR、标题相似或核实失败的任务。' +
      (list.some((i) => i.pending) ? '打开候选项后再核实 PR。' : '')
    )
  }
  const tasks: Task[] = []
  function tool(name: string, label: string, description: string, run: Task['run']) {
    tasks.push({ name, label, description, run })
  }
  // GitHub never receives conversational history or model-generated search terms.
  if (guidedPlan(text)[0] === 'search_issues') {
    tool(
      'search_issues',
      '搜索 GitHub 并排序',
      '按本次输入的关键词与偏好搜索公开 Issue。',
      async (signal) => {
        const q = text === '按偏好搜索 GitHub' ? personalQuery(skills) : issueQuery(text, skills)
        const result = await searchIssues(q, signal)
        findings.search = result
        return (
          '搜索条件\n' +
          q +
          '\n' +
          rank(result.issues) +
          (result.incomplete ? ' GitHub 仅返回了部分结果。' : '')
        )
      },
    )
  }
  tool(
    'rank_issues',
    '匹配技术栈与标签',
    '在当前列表中挑选符合技术栈且没有已知重复工作的任务。',
    async () => rank(issues),
  )
  tool(
    'inspect_issue',
    '核对 Issue 与重复工作',
    '读取 Issue、匹配依据、负责人、关联 PR 和讨论。',
    async (signal) => {
      if (work.evidenceAlert) {
        findings.next = 0
        return evidenceNotice(issue(), work) +
          (work.evidenceAlert === 'changed' ? '\n当前负责人 · ' + assignees(issue()) : '')
      }
      const i = await readIssue(signal)
      const caution =
        category(i) === 'active'
          ? '已有相关工作，先询问能否协作。'
          : category(i) === 'discuss'
            ? '建议先与维护者确认范围。'
            : '可以进一步调查，认领前请核对最新讨论。'
      const discussion = i.discussion?.length
        ? '\n最近留言 · @' + i.discussion[0].author + '\n' + i.discussion[0].body.trim().slice(0, 200)
        : i.discussion
          ? '\n暂无留言。'
          : '\n尚未核实讨论。'
      const criteria = Array.from(i.body.matchAll(/^\s*[-*] \[ \]\s+(.+)$/gm), (m) =>
        m[1].slice(0, 170),
      ).slice(0, 5)
      findings.next = 0
      return [
        caution,
        score(i, skills, focus.profile) + ' 分 · ' + reasons(i, skills, focus.profile),
        excerpt(i).slice(0, 220),
        ...(criteria.length ? ['验收条件', ...criteria.map((c) => '• ' + c)] : []),
        '负责人 · ' + assignees(i) + '\n关联 PR · ' + pullRequests(i),
        ...(i.prs ?? []).slice(0, 4).map((p) =>
          '#' + p.number + ' · ' + p.title + ' · ' + (p.reference || '时间线引用'),
        ),
        ...(i.possiblePrs ?? []).map((p) => '仅标题相似，待核实 · #' + p.number + ' ' + p.title),
        ...(i.prCheck && Object.values(i.prCheck).some((state) => state !== 'complete')
          ? ['本次核查不完整，请到 GitHub 确认。']
          : []),
        discussion.trimStart(),
      ].join('\n')
    },
  )
  tool('draft_reply', '拟好英文留言', '根据现有分工起草英文留言，仅预览。', async (signal) => {
    const i = await readIssue(signal)
    const draft = draftText(i)
    findings.preview = {
      label: note?.draft !== undefined ? '替换本地留言草稿' : '保存到草稿箱',
      text: draft,
      change: { draft, work: { step: 0 } },
    }
    return (
      '已根据' + (category(i) === 'active' ? '已有分工' : '参与意向') + '起草留言，发布前请核对原文。'
    )
  })

  async function investigate(signal: AbortSignal) {
    if (work.codex) throw Error('外部任务已锁定基线。请在源码调查中查看任务包。')
    const i = await readIssue(signal)
    let extra = ''
    const request = sourceRequest(text, i.repo)
    const selected = workFiles(work)
    const saved = selected.find(f => f.path === request.path)
    if (!i.demo && work.path && work.original !== undefined && (!request.path || request.path === work.path))
      candidate = { ...work }
    else if (!i.demo && saved) candidate = { ...work, ...switchFile(work, saved) }
    else if (i.demo) {
      const sample = await api<Example>(
        'lab',
        { action: 'example', title: i.title, number: i.number },
        signal,
      )
      candidate = {
        ...work,
        ...sample,
        summary:
          i.number === 218
            ? 'Explain the 30-second session read timeout, distinguish it from the HTTP connection timeout and show a 60-second override.'
            : 'Add reproduction steps and the expected result to the example documentation.',
      }
    } else {
      // An explicit additional path only needs a blob from the already pinned revision.
      const ctx = request.path && work.ref && work.branch
        ? { branch: work.branch, ref: work.ref, paths: [request.path], guide: null }
        : await api<Context>(
            'context?' + new URLSearchParams({ repo: i.repo, number: String(i.number), ...(work.ref ? { ref: work.ref } : {}) }),
            undefined,
            signal,
          )
      if (work.ref && ctx.ref !== work.ref) throw Error('调查版本与现有文件不一致。')
      const path = request.path || ctx.paths.find((p) => p !== ctx.guide)
      if (!path) throw Error('未找到可读取的候选文本文件。')
      const get = (p: string) =>
        api<Source>(
          'file?' + new URLSearchParams({ repo: i.repo, ref: ctx.ref, path: p }),
          undefined,
          signal,
        )
      const file = await get(path)
      candidate = { branch: ctx.branch, ref: ctx.ref, url: file.url, path, original: file.content }
      extra = ctx.paths.length > 1 ? '\n其他候选\n' + ctx.paths.filter(p => p !== path).slice(0, 2).join('\n') : ''
      if (ctx.guide) {
        try {
          const guide = await get(ctx.guide)
          const line = guide.content
            .split('\n')
            .find((l) => /pytest|test |pull request|commit |提交|测试/i.test(l))
          extra += '\n' + ctx.guide + '\n' + (line?.trim() || guide.content.trim()).slice(0, 200)
        } catch {
          signal.throwIfAborted()
          extra += '\n未能读取贡献指南。'
        }
      }
    }
    const path = candidate.path!
    const revision = candidate.ref
    const lines = candidate.original!.split('\n')
    const index = sourceIndex(lines, i.title, i.body, request.keyword)
    candidate.sourceLine = index < 0 ? undefined : index + 1
    const snippet = index < 0 ? '未找到匹配行，请指定关键词或其他文件。'
      : 'L' + (index + 1) + ' · ' + lines[index].trim().slice(0, 180)
    if (candidate.url && index >= 0) findings.source = { url: candidate.url, line: index + 1 }
    if (work.path && path !== work.path) {
      if (!saved && selected.length >= 8) throw Error('每个补丁最多包含 8 个文件。')
      const file = { path, original: candidate.original!, url: candidate.url, sourceLine: candidate.sourceLine,
        edited: saved?.edited }
      findings.preview = {
        label: saved ? '切换至此文件' : '加入修改列表',
        text: path + '\n' + snippet,
        change: { work: { ...switchFile(work, file), step: 1 } },
      }
      // Subsequent patch tools still target the confirmed file until the user switches.
      candidate = undefined
    } else if (!work.path)
      findings.preview = {
        label: i.demo ? '载入演示文件' : '选用此文件',
        text: path + '\n' + snippet,
        change: { work: { ...candidate, summary: work.summary || candidate.summary, step: 1 } },
      }
    findings.next = 1
    return (
      (i.demo ? '演练文件' : work.path === path ? '已选文件' : '候选文件') +
      ' · ' +
      path +
      (revision ? ' @ ' + revision.slice(0, 9) : '') +
      '\n' +
      snippet +
      extra
    )
  }
  tool('find_source', '定位源码与贡献指南', '查找候选路径、阅读源码和贡献指南片段。', investigate)
  tool(
    'suggest_patch',
    '准备候选改动',
    '为演示或已选文件提出单文件改动，不直接写入。',
    async (signal) => {
      if (work.codex) throw Error('Codex 任务需从工作区回收补丁。')
      const i = await readIssue(signal)
      if (i.demo) {
        if (!candidate) await investigate(signal)
        edited = candidate!.suggested
        summary = work.summary || candidate!.summary
      } else {
        if (!work.path || !work.original) throw Error('请先调查源码，确认要修改的目标文件。')
        if (!provider)
          throw Error('请先在助手中选择已配置的模型 API，也可以手动修改后再检查。')
        const proposal = await api<{ edited: string; summary: string }>(
          'assistant',
          { title: i.title, description: i.body, path: work.path, original: work.original, provider },
          signal,
        )
        edited = proposal.edited
        // An investigation may already document overlapping work or limits.
        summary = work.summary?.trim() ? work.summary : proposal.summary
      }
      return i.demo ? '已准备内置文档示例。' : summary || '已生成候选修改。'
    },
  )
  tool(
    'check_patch',
    '生成差异并检查',
    '检查当前改动、静态问题及已有回归记录。演示会对比文档修改前后。',
    async (signal) => {
      if (work.codex) {
        findings.next = work.codex.report ? 3 : 2
        return work.codex.report ? '已校验外部任务和补丁，请独立复核测试。' : '等待回收 Codex 结果。'
      }
      const i = issue()
      const base = candidate ?? work
      const next = edited ?? base.edited ?? base.original
      if (!base.path || next === undefined || !modifiedFiles({ ...base, edited: next }).length) {
        findings.next = base.path ? 2 : 1
        return (
          '当前还没有改动。' +
          (i.demo ? '先在“复现与修改”中采用示例修改。' : '选定文件后先记录修改前现象，并在编辑区修改文件。')
        )
      }
      const check = await checkFile(i, base, next, signal)
      const failed = check.checks.filter((c) => !c.passed)
      if (failed.length) {
        delete findings.preview
        return '检查未通过，未应用。\n' + failed.map((c) => c.name + ' · ' + c.detail).join('\n')
      }
      const changed = next !== work.edited || work.check?.patch !== check.patch
      const result: Work = { ...base, edited: next, summary, step: 3, check }
      if (changed) Object.assign(result, {
        origin: undefined, outcome: undefined, publicVerification: undefined, after: undefined, exits: undefined, previousRun: undefined,
      })
      if (check.baseline && check.result)
        Object.assign(result, {
          origin: 'example',
          runVersion: (work.runVersion ?? 0) + 1,
          outcome: check.result.passed ? 'pass' : 'fail',
          before: check.baseline.output,
          after: check.result.output,
        })
      findings.preview = {
        label: edited !== undefined ? '采纳补丁并查看验证' : '查看验证记录',
        text: check.patch,
        change: { work: result },
      }
      findings.next = 3
      return (
        '差异 +' +
        check.added +
        ' −' +
        check.removed +
        '，' +
        check.checks.length +
        ' 项静态检查通过。' +
        (check.result
          ? '\n演示检查 · 修改前' +
            (check.baseline?.passed ? '通过' : '未通过') +
            '，修改后' +
            (check.result.passed ? '通过' : '未通过') +
            '。'
          : changed || !result.outcome
            ? '尚未运行项目测试，请手动验证或导入 Docker 结果。'
            : '保留当前补丁已有的回归记录 · ' + result.outcome)
      )
    },
  )
  tool('prepare_pr', '准备 PR 草稿', '根据修改摘要生成 GitHub 英文稿和本地中文对照，列出缺口。', async (signal) => {
    const i = issue()
    if (work.evidenceAlert) {
      findings.next = 0
      return evidenceNotice(i, work)
    }
    const done = progress(work, note?.verified ?? [], i)
    const todo = stages.slice(0, 4).filter((_, k) => !done[k])
    const link = text.match(/\b(Fixes|Closes|Related to)\s+#(\d+)\b/i)
    const fixesIssue = link && Number(link[2]) === i.number && !/不要|不用|禁止|do not|don't/i.test(text.slice(0, link.index).slice(-12))
      ? !/^related/i.test(link[1]) : work.fixesIssue
    const draftWork = { ...work, fixesIssue }
    const draft = provider && work.summary?.trim() ? await composePR(i, draftWork, provider, signal) : undefined
    const pr = draft ?? generatePR(i, draftWork)
    const review = draft?.localReview
    findings.preview = {
      label:
        work.pr?.body !== undefined || work.pr?.title !== undefined
          ? '替换本地 PR 草稿'
          : '查看 PR 草稿',
      text: pr.title + '\n\n' + pr.body,
      chinese: review && review.titleZh + '\n\n' + review.bodyZh,
      change: {
        work: {
          step: 4,
          fixesIssue,
          pr: {
            ...work.pr,
            title: undefined,
            body: undefined,
            bodyBasis: undefined,
            localReview: undefined,
            ...draft,
            previousBody: work.pr?.body ?? work.pr?.previousBody,
          },
        },
      },
    }
    const advice = todo.length
      ? '提交准备尚缺 · ' + todo.join('、')
      : '请审阅变更、测试记录和目标分支。' +
          (work.outcome === 'skip' ? '测试已跳过，请在正文补充可公开的原因。' : '')
    const result = review ? '已生成英文 PR 草稿和本地中文对照。' :
      !work.summary?.trim() ? '请先补充修改摘要，当前仅展示模板。' : ''
    return [result, prReminder(i), advice].filter(Boolean).join('\n')
  })
  tool('track_pr', '读取 PR 状态', '读取关联 PR 的状态和评论数量。', async (signal) => {
    const i = issue()
    let tracked = work.pr?.tracked
    const number = Number(text.match(/#(\d+)/)?.[1] ?? tracked?.number)
    if (!number || (i.demo && !tracked)) {
      findings.next = 4
      return '尚未关联 PR，请在“PR 与跟进”中关联编号。'
    }
    if (!i.demo)
      tracked = await api<Tracked>(
        'pr?' + new URLSearchParams({ repo: i.repo, number: String(number) }),
        undefined,
        signal,
      )
    if (!tracked) throw Error('无法核实 PR。')
    if (!i.demo && (number !== tracked.number ||
        tracked.url.toLowerCase() !== `https://github.com/${i.repo.toLowerCase()}/pull/${number}` ||
        !Object.hasOwn(states, tracked.state))) throw Error('返回的 PR 与当前仓库或编号不符。')
    const old = work.pr?.tracked?.number
    const replacing = old && old !== tracked.number
    findings.preview = {
      label: '在工作区跟进',
      confirmMessage: replacing
        ? `将跟进的 PR 从 #${old} 切换到 #${tracked.number}。原有备忘按编号单独保留。`
        : undefined,
      change: { work: { step: 4, pr: changeTracking(work.pr ?? {}, tracked) } },
    }
    return (
      (i.demo ? '模拟 ' : '') +
      '#' +
      tracked.number +
      ' · ' +
      states[tracked.state] +
      ' · ' +
      tracked.comments +
      ' 条评论\n' +
      tracked.title
    )
  })
  tool('next_step', '检查当前进度', '列出最先需要补齐的步骤和后续操作。', async () => {
    const i = issue()
    const done = progress(work, note?.verified ?? [], i)
    const first = done.indexOf(false)
    const next = (first < 0 ? 4 : first) as Stage
    findings.next = next
    return (
      '已完成 ' +
      done.slice(0, 4).filter(Boolean).length +
      ' / 4 项准备。\n' +
      [
        evidenceNotice(i, work) || '请人工阅读 Issue、负责人和关联 PR、近期讨论，逐项核对。',
        '选定要修改的文件，并填写调查结论与修改计划。',
        '记录修改前现象、编辑文件，再生成补丁。',
        '检查差异，并运行项目回归测试或导入容器结果。',
        work.pr?.tracked ? '刷新 PR 状态，记录评审反馈。' : '核对 PR 草稿，在提交前完成人工审核。',
      ][next]
    )
  })
  return tasks
}
