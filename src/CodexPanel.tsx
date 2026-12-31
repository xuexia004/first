import { useMemo, useRef, useState } from 'react'
import { ArrowRight, Copy, Download, FileCheck, Package, Terminal, Upload } from 'lucide-react'
import { Diff, Panel, useJob } from './Steps'
import { api, modifiedFiles, resetRun, saveFile, type StepProps } from './workflow'
import { acceptCodex, makeTask, taskContext, type Leads } from './codexTask'
import { loadGuidelines } from './ContributionGuide'
import { checklistPrefix, readProgress, type Analysis } from './ChecklistPanel'
import { codexPatchStats, parseCodexResult, type CodexResult } from './codexResult'

const basic = '复现原问题，覆盖正常路径和边界条件。补充回归测试，确认保留现有默认行为。'
const labels = { passed: '通过', failed: '失败', skipped: '未运行' }

export function CodexPanel({ issue, work, update, verified, stale, toast, go, localCodex, analysis }: StepProps & {
  analysis?: Analysis
  verified: boolean
  localCodex?: boolean
}) {
  const { busy, run, status } = useJob()
  const c = work.codex
  const [expanded, expand] = useState(false)
  const [goal, setGoal] = useState(c?.task.acceptance ?? basic)
  const [preview, setPreview] = useState<CodexResult>()
  const [summary, setSummary] = useState('')
  const diff = preview?.patch ?? work.check?.patch
  const stats = useMemo(() => c && diff ? codexPatchStats(diff) : undefined, [c, diff])
  const [confirm, setConfirm] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const locked = !verified || stale || !!work.pr?.tracked
  const inUse = !!(work.check?.patch || modifiedFiles(work).length || work.before || work.after || work.command)
  const local = localCodex && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  async function pack() {
    const prefix = checklistPrefix(issue.repo, issue.number)
    const query = new URLSearchParams({ repo: issue.repo, number: String(issue.number) })
    const [tree, related] = await Promise.all([
      taskContext(issue.repo, issue.number, work.ref || analysis?.list?.ref || '', api),
      api<Leads>('related-prs?' + query, undefined, AbortSignal.timeout(13000)).catch(() => undefined),
    ])
    const policy = await loadGuidelines(issue.repo, tree.ref).catch(() => undefined)
    // The guide panel can still be loading after a reload. Recheck the pinned key here.
    const list = analysis?.list ?? readProgress(prefix + tree.ref).list
    return makeTask(issue, work, tree, goal, related, policy, list)
  }
  if (!c) return <section className="card codex-launch">
    <div className="codex-actions">
      <Terminal size={20} /><strong>交给 Codex</strong>
      <span>适合跨模块改动、新增文件和本地测试</span>
      <button className="btn" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        {expanded ? '收起' : '准备任务包'}<ArrowRight />
      </button>
    </div>
    {expanded && <>
      <label className="work-field">验收要求
        <textarea maxLength={4000} disabled={busy} value={goal} onChange={e => setGoal(e.target.value)} />
      </label>
      <div className="codex-actions">
        <button className="btn primary" disabled={locked || inUse || busy || !goal.trim() || analysis?.running}
          onClick={() => run('固定提交并查找相关 PR', pack, task => {
            update({ codex: { task, updatedAt: issue.updatedAt } })
            window.scrollTo(0, 0)
          })}><Package />生成 Codex 任务包</button>
        <span>{locked ? '请先完成证据核对，已关联 PR 的任务无法重新打包。'
          : inUse ? '此任务已有编辑或验证记录，请保留当前工作并继续网页流程。' : '打包后可先审阅任务，再决定是否启动。'}</span>
      </div>
      <p className="ref">{analysis?.running ? '正在分析贡献要求，完成后可打包。' : analysis?.list
        ? `将附上 ${analysis.list.items.length} 项中文贡献要求和原文位置，不含勾选记录。`
        : '展开上方「贡献要求」可用 AI 提炼中文清单。直接打包将附可用的原文位置和关键词提示。'}</p>
      {status}
    </>}
  </section>

  const { task, report } = c
  const outdated = c.updatedAt !== issue.updatedAt
  const filename = `contriblens-${task.id}.json`
  const command = `python contriblens_codex.py "$HOME/Downloads/${filename}"`
  const receive = (input?: File) => {
    setPreview(undefined)
    run('核对任务、路径和补丁摘要', async () => {
      if (input && input.size > 3 * 1024 * 1024) throw Error('结果不能超过 3 MiB。')
      const raw = input ? new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer())
        : JSON.stringify(await api('codex/result', { id: task.id }))
      return parseCodexResult(raw, task)
    }, result => {
      const { patch, ...details } = result
      if (report && patch === work.check?.patch && JSON.stringify(report) === JSON.stringify(details))
        toast('已接收相同结果。')
      else {
        setPreview(result)
        setSummary(result.summary)
      }
    })
  }
  const shown = preview ?? report
  return <div className="work-grid codex-grid">
    <Panel title="Codex 任务包" icon={<Package />}>
      <strong>{task.repo} · #{task.issue}</strong>
      <a href={`https://github.com/${task.repo}/tree/${task.baseSha}`} target="_blank" rel="noreferrer">
        {task.baseBranch} · {task.baseSha.slice(0, 12)}</a>
      <p className="explain">{task.acceptance}</p>
      {(report ? c.previousSummary : work.summary) && <details>
        <summary>原调查记录 · 退出任务时恢复</summary>
        <p className="explain">{report ? c.previousSummary : work.summary}</p>
      </details>}
      <p className="ref">{task.context.paths.length} 条候选路径{task.context.truncated && '（部分）'} · {task.context.guide || '请在检出中查找贡献指南'}</p>
      {task.contribution?.checklist && <p className="ref">已附 {task.contribution.checklist.items.length} 项中文贡献要求 · {task.contribution.checklist.model}
        {task.contribution.checklist.partial && ' · 清单可能不完整，请逐份核对原文'}</p>}
      {task.contribution && <p className="ref">{task.contribution.status === 'ready'
        ? `已附 ${task.contribution.files.length} 份贡献文件的路径与 ${task.contribution.checks.length} 项核对提示`
        : '贡献要求尚未完整核实，请在检出中检查指南与 PR 模板。'}</p>}
      <p className="ref">按编号检索 PR · {task.related ? `${task.related.items.length} 条线索${task.related.incomplete ? '（部分结果）' : ''}` : '请查看任务说明，必要时手动核查'}
        {task.related?.items.map(p => <a key={p.number} href={`https://github.com/${task.repo}/pull/${p.number}`}
          target="_blank" rel="noreferrer"> #{p.number} {p.state}</a>)}</p>
      <details><summary>检查任务说明和 GitHub 资料</summary><pre className="log">{task.prompt}</pre></details>
      {(locked || outdated) && <p className="pr-alert" role="alert">{outdated
        ? 'Issue 已更新。请保留旧结果并重新打包。' : '请先重新核对证据，或查看已关联的 PR。'}</p>}
      <div className="codex-actions">
        <button className="btn" onClick={() => saveFile(filename, JSON.stringify(task, null, 2))}><Download />下载任务包</button>
        <button className="text-btn" onClick={() => saveFile(`TASK-${task.id}.md`, task.prompt)}>下载说明</button>
      </div>
      <h3>在本机执行</h3>
      <p className="explain">在 ContribLens 目录运行。请先检查任务内容和下载路径，确认已登录 Codex CLI。默认在独立目录检出并修改代码。</p>
      <pre className="log">{command}</pre>
      <button className="btn" disabled={locked || outdated} onClick={async () => {
        try { await navigator.clipboard.writeText(command); toast('已复制本机命令。') }
        catch { toast('请手动复制上方命令。') }
      }}><Copy />复制执行命令</button>
      <details><summary>已有检出或要重新回收</summary>
        <p className="explain">指定干净检出可追加 --repo ./project。人工调整后追加 --collect，只收回补丁。请保留原来的 --repo 参数。</p>
        <pre className="log">~/.contriblens/codex/{task.id}/result.json</pre>
      </details>
      {!work.pr?.tracked && (!confirm ? <button className="text-btn" onClick={() => setConfirm(true)}>退出外部任务</button>
        : <div className="codex-actions"><p className="explain">将移除本页任务和已接收的验证记录，保留磁盘上的文件。</p>
          <button className="btn" onClick={() => setConfirm(false)}>取消</button>
          <button className="btn" disabled={busy} onClick={() => {
            update({ codex: undefined, step: 1, ...(report && { ...resetRun, before: undefined, command: undefined,
              summary: c.previousSummary,
              ...(!work.path && { ref: undefined, branch: undefined }),
              fixesIssue: false, runVersion: (work.runVersion ?? 0) + 1 }) })
            setPreview(undefined); setConfirm(false)
          }}>确认退出</button>
        </div>)}
    </Panel>
    <Panel title={preview ? '审阅返回结果' : report ? '已接收修改' : '等待 Codex 返回'} icon={<FileCheck />}>
      <div className="codex-actions">
        {local && <button className="btn primary" disabled={busy} onClick={() => receive()}>读取本机结果</button>}
        <button className={local ? 'btn' : 'btn primary'} disabled={busy} onClick={() => file.current?.click()}><Upload />导入 result.json</button>
        <input type="file" hidden ref={file} accept=".json" aria-label="Codex 结果文件"
          onChange={e => { const f = e.target.files?.[0]; if (f) receive(f); e.target.value = '' }} />
      </div>
      {!local && !shown && <p className="explain">请选择本机文件 <code>~/.contriblens/codex/{task.id}/result.json</code>。</p>}
      {status}
      {!shown && <p className="explain">命令完成后，在这里核对文件差异、测试和风险。此页可关闭，稍后从贡献记录继续。</p>}
      {shown && diff && stats && <>
        <div className="chosen-summary">{shown.mode === 'manual' ? '手动回收' : 'Codex CLI'} · {shown.paths.length} 个文件 · +{stats.added} / −{stats.removed} · {shown.patchSha256.slice(0, 12)}</div>
        {preview ? <label className="work-field">修改摘要（接收后随账号同步，用于 PR 草稿）
          <textarea maxLength={2000} value={summary} onChange={e => setSummary(e.target.value)} />
        </label> : <p className="explain">{work.summary || shown.summary}</p>}
        <Diff key={shown.patchSha256} text={diff} paths={shown.paths} />
        <h3>外部报告 · {preview || !work.outcome ? '需独立验证' : '原始执行记录'}</h3>
        {!!shown.tests.length && <p className="ref">{(['passed', 'failed', 'skipped'] as const)
          .map(s => labels[s] + ' ' + shown.tests.filter(t => t.status === s).length).join(' · ')}。记录包含复现和重试。</p>}
        {shown.tests.map((t, k) => <details key={k}>
          <summary>{labels[t.status]} · {t.command}</summary><p className="explain">{t.detail}</p>
        </details>)}
        {!shown.tests.length && <p>未提供测试记录</p>}
        {shown.verification && <p className="explain">{shown.verification}</p>}
        {shown.risks.map((r, k) => <p key={k} className="pr-alert">{r}</p>)}
        {preview ? <div className="codex-actions">
          <button className="btn primary" disabled={locked || outdated || busy || !summary.trim()}
            onClick={() => {
              update({ ...acceptCodex(work, preview), summary: summary.trim() })
              setPreview(undefined); window.scrollTo(0, 0)
            }}>{report ? '替换补丁并重置验证' : '接收补丁，进入验证'}<ArrowRight /></button>
          <button className="btn" onClick={() => setPreview(undefined)}>取消预览</button>
        </div> : <button className="btn" onClick={() => go(3)}>查看回归验证<ArrowRight /></button>}
      </>}
    </Panel>
  </div>
}
