import { useEffect, useState } from 'react'
import { api, type Work } from './workflow'
import type { Issue } from './types'
import { downloadName, patchHash } from './verification'

export function ForkBranch({ issue, work, fork, head, ready, associate, onMatch, toast }: {
  issue: Issue; work: Work; fork: string; head: string; ready: boolean
  associate: (number: number) => void; onMatch: (matched: boolean) => void; toast: (text: string) => void
}) {
  const [lookup, setLookup] = useState(0)
  const [tip, setTip] = useState<{ sha: string; number: number | null }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const base = work.branch ?? ''
  const repo = issue.repo
  const safe = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) && /^[a-z0-9_][a-z0-9_./-]{0,199}$/i.test(head)
    && fork.toLowerCase() !== repo.split('/')[0].toLowerCase()
  useEffect(() => {
    if (!lookup) return
    const controller = new AbortController()
    setBusy(true)
    setError('')
    setTip(undefined)
    api<{ sha: string; number: number | null }>('branch-pr?' + new URLSearchParams({
      repo, fork, branch: head, base,
    }), undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]))
      .then(data => {
        if (!controller.signal.aborted) {
          setTip(data)
          onMatch(!!data.number)
        }
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
      .finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [lookup, repo, fork, head, base])

  async function copy() {
    try {
      const digest = await patchHash(work.check!.patch)
      const filename = downloadName(issue, work.ref, 'patch', work.check?.digest)
      const command = `python contriblens_push.py --repo ./project --upstream ${repo} --fork ${fork} --branch ${head} --base ${work.ref} --patch ${filename} --sha256 ${digest}`
      await navigator.clipboard.writeText(command)
      toast('已复制推送命令，请按本机位置调整项目和补丁路径。')
    } catch { toast('无法复制，仍可手动推送并核对分支。') }
  }
  return <>
    <p className="pr-hint">{work.codex
      ? '请先在独立检出中复核补丁、测试和上游贡献要求。确认要发布时，手动推送至个人 Fork 的新分支，再核对远端。'
      : '在 ContribLens 目录运行复制的命令。把 ./project 改为干净检出目录，核对补丁路径。确认差异后才会提交并推送到新分支。'}</p>
    <div className="pr-line">
      {!work.codex && safe && ready && work.check?.patch && /^[a-f0-9]{40}$/i.test(work.ref ?? '') &&
        <button className="btn" onClick={copy}>复制推送命令</button>}
      <button className="btn" disabled={busy} onClick={() => setLookup(x => x + 1)}>
        {busy ? '正在查询…' : '核对分支并查找 PR'}
      </button>
    </div>
    {error && <p role="alert" className="pr-alert">{error}</p>}
    {tip && <div className="pr-hint">
      远端提交 <a target="_blank" rel="noreferrer" href={`https://github.com/${fork}/${repo.split('/')[1]}/commit/${tip.sha}`}>{tip.sha.slice(0, 12)}</a>
      {tip.number ? <button className="btn" onClick={() => associate(tip.number!)}>关联已有 PR #{tip.number}</button>
        : ' · 未发现对应 PR'}
    </div>}
  </>
}
