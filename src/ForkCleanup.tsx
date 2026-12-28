import { useEffect, useRef, useState } from 'react'
import type { ActiveSession } from './cloudSync'

type Job = {
  status: 'off' | 'registered' | 'waiting' | 'confirm' | 'retry' | 'paused' | 'kept' | 'deleted' | 'unknown' | 'deleting'
  message?: string
  checked?: number
  fork?: string
  branch?: string
  sha?: string
}

export function ForkCleanup({ session, task, number, open }: {
  session: ActiveSession
  task: string
  number: number
  open: boolean
}) {
  const [job, setJob] = useState<Job>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const secret = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)

  async function manage(action: 'status' | 'register' | 'enable' | 'pause', quiet = false) {
    if (pending.current) {
      if (quiet || busy) return
      pending.current.abort()
    }
    const controller = pending.current = new AbortController()
    const body = JSON.stringify({ action, task, number, ...(action === 'enable'
      ? { fork: job?.fork, token: secret.current?.value.trim() }
      : {}) })
    if (secret.current && action !== 'status') secret.current.value = ''
    if (!quiet) {
      setBusy(true)
      setError('')
    }
    try {
      const response = await fetch('/api/fork-cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]),
      })
      const result = await response.json()
      if (!response.ok) throw Error(result.error || '无法读取自动清理设置。')
      if (!controller.signal.aborted) setJob(result)
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : '请重新核对清理状态。')
    } finally {
      if (pending.current === controller) {
        setBusy(false)
        pending.current = null
      }
    }
  }
  useEffect(() => {
    void manage('status')
    const timer = window.setInterval(() => {
      if (!document.hidden) void manage('status', true)
    }, 60000)
    return () => {
      window.clearInterval(timer)
      pending.current?.abort()
      pending.current = null
    }
  }, [task, number, session.csrf])
  if ((!job || job.status === 'off') && !open && !error) return null
  const active = job && ['waiting', 'confirm', 'retry'].includes(job.status)
  const canEnable = job && ['registered', 'paused', 'retry'].includes(job.status)
  const params = new URLSearchParams({
    name: 'ContribLens ' + job?.fork?.split('/')[1],
    target_name: session.user.login, expires_in: '90',
    administration: 'write', contents: 'read', pull_requests: 'read',
  })
  return (
    <details className="fork-cleanup">
      <summary>合并后清理整个 Fork{active ? ' · 已启用' : job?.status === 'deleted' ? ' · 已删除' : ''}</summary>
      {job?.fork && <p><strong>{job.fork}</strong> · {job.branch} · {job.sha?.slice(0, 10)}</p>}
      {job?.message && <p role="status">{job.message}</p>}
      {job?.checked && <p>上次检查或设置于 {new Date(job.checked * 1000).toLocaleString('zh-CN')}</p>}
      {job?.status === 'off' && open && <>
        <p>仅登记本次贡献新建的专用 Fork。登记会核对分支和提交，不会删除仓库。</p>
        <button className="btn" disabled={busy} onClick={() => manage('register')}>登记专用 Fork</button>
      </>}
      {canEnable && <>
        <p>在 GitHub <a href={'https://github.com/settings/personal-access-tokens/new?' + params}
          target="_blank" rel="noreferrer">创建细粒度令牌 ↗</a>，仅选择 {job.fork}。使用管理读写、代码与 PR 只读权限。</p>
        <label>清理令牌
          <input ref={secret} type="password" autoComplete="new-password" spellCheck={false}
            maxLength={512} placeholder="仅在此 Windows 用户下加密保存" />
        </label>
        <p>合并后核验两次，通过后删除整个 {job.fork}。另有未合并 PR、分支或个人改动时保留。解除关联会停用清理。</p>
        <button className="btn" disabled={busy} onClick={() => manage('enable')}>授权合并后删除此 Fork</button>
      </>}
      {active && <>
        <p>退出账号或关闭页面后仍会检查。本机服务停止期间暂停，重启后补查。</p>
        <button className="text-btn" disabled={busy} onClick={() => manage('pause')}>停用并清除本机令牌</button>
      </>}
      {busy && <p>正在核对…</p>}
      {error && <p className="pr-alert" role="alert">{error} <button className="text-btn" disabled={busy}
        onClick={() => manage('status')}>刷新设置</button></p>}
    </details>
  )
}
