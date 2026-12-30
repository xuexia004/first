import { lazy, Suspense, useEffect, useEffectEvent, useState } from 'react'
import { Languages } from 'lucide-react'
import { localKey } from './model'
import { useModelProviders } from './modelProviders'
import { Select } from './SelectMenu'
import { currentReview, type ChineseReview } from './prDraft'
import { api, composePR, type PRWork, type StageProps } from './workflow'

const MarkdownBody = lazy(() => import('./MarkdownBody'))

type Props = Pick<StageProps, 'issue' | 'work'> & {
  title: string
  body: string
  blocked: boolean
  save: (draft: Partial<PRWork>) => void
}

export function PRChinese({ issue, work, title, body, blocked, save }: Props) {
  const { options, error } = useModelProviders(import.meta.env.MODE !== 'showcase')
  const [selected, setSelected] = useState(() => {
    try { return JSON.parse(localStorage.getItem(localKey('pi-provider')) || '""') as string }
    catch { return '' }
  })
  const provider = options.find(([id]) => id === selected)?.[0] ?? options[0]?.[0]
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const prior = work.pr?.localReview
  const review = currentReview(prior, title, body)
  // Only generate public text for an untouched template. Handwritten drafts are translation-only.
  const compose = work.pr?.title === undefined && work.pr?.body === undefined && !!work.summary?.trim()
  const source = JSON.stringify([title, body, compose, issue.title, work.summary, work.publicVerification, work.fixesIssue, work.runVersion, blocked])
  const finish = useEffectEvent((key: string, patch?: Partial<PRWork>, reason = '') => {
    setBusy(false)
    if (key !== source || blocked) return
    if (patch) save(patch)
    setFailure(reason)
  })
  useEffect(() => {
    if (!busy) return
    const controller = new AbortController()
    async function run() {
      try {
        const draft = compose
          ? await composePR(issue, work, provider, controller.signal)
          : { localReview: { sourceTitle: title, sourceBody: body,
              ...await api<Pick<ChineseReview, 'titleZh' | 'bodyZh'>>('pr-draft',
                { mode: 'translate', provider, title, body },
                AbortSignal.any([controller.signal, AbortSignal.timeout(88000)])) } }
        if (!controller.signal.aborted) finish(source, draft)
      } catch (e) {
        if (!controller.signal.aborted) finish(source, undefined,
          e instanceof Error ? e.message : '未能生成中文对照，请重试。')
      }
    }
    void run()
    return () => controller.abort()
  }, [busy])

  if (!provider && !review && !prior && !error) return null
  return (
    <section className="pr-chinese" aria-label="中文对照" lang="zh-CN">
      <div className="pr-line">
        <strong><Languages size={17} />中文对照</strong>
        <span>仅本机 · 不提交到 GitHub</span>
      </div>
      {review ? (
        <>
          <h3>{review.titleZh}</h3>
          <div className="pr-translation">
            <Suspense fallback={review.bodyZh}>
              <MarkdownBody text={review.bodyZh} base={issue.url} />
            </Suspense>
          </div>
        </>
      ) : (
        <>
          {prior && <p>英文稿已变化，旧译文已隐藏。</p>}
          {provider && <div className="pr-line">
            <Select label="PR 草稿模型" variant="inline" options={options} value={provider}
              onChange={value => { setSelected(value); setFailure('') }} disabled={busy} />
            <button className="btn" disabled={busy || blocked || !title.trim() || !body.trim()}
              onClick={() => { setFailure(''); setBusy(true) }}>
              {busy ? '正在生成…' : compose ? '生成中英草稿' : prior ? '更新中文对照' : '生成中文对照'}
            </button>
          </div>}
          {provider && !compose && <p>仅将当前标题与正文发给所选模型翻译，英文稿保持原样。</p>}
          {(failure || error) && <p className="pr-alert" role="alert">{failure || error}</p>}
        </>
      )}
    </section>
  )
}
