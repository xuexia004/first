import { useEffect, useState } from 'react'
import { Star } from 'lucide-react'
import { api } from './workflow'

export type StarRange = { minStars: string; maxStars: string }
export const anyStars = { minStars: '', maxStars: '' }

export function rangeError({ minStars, maxStars }: StarRange) {
  if (![minStars, maxStars].every((v) => /^\d{0,9}$/.test(v))) return 'Star 数请填写不超过 9 位的非负整数。'
  return minStars && maxStars && +minStars > +maxStars ? '最低 Star 数不能高于最高值。' : ''
}

export function StarFilter({ range, change }: { range: StarRange; change: (value: StarRange) => void }) {
  const error = rangeError(range)
  return (
    <div className="star-field" role="group" aria-label="仓库 Star 数">
      <div className="star-label"><Star size={15} /> 仓库 Star 数<span>含上下限</span></div>
      <div className="star-inputs">
        {(['minStars', 'maxStars'] as const).map((key, index) => (
          <label key={key}>
            {index ? '最高' : '最低'}
            <input inputMode="numeric" autoComplete="off" placeholder="不限" aria-label={index ? '最高 Star 数' : '最低 Star 数'}
              aria-invalid={!!error} value={range[key] ?? ''}
              onChange={(e) => change({ ...range, [key]: e.target.value.trim() })} />
          </label>
        ))}
      </div>
      <div className="star-presets">
        {[0, 100, 1000, 10000, 50000].map((n) => (
          <button key={n} type="button" aria-pressed={!range.maxStars && (range.minStars || '') === (n ? String(n) : '')}
            onClick={() => change({ minStars: n ? String(n) : '', maxStars: '' })}>
            {n ? (n >= 1000 ? n / 1000 + 'k' : n) + '+' : '不限'}
          </button>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  )
}

type Counts = Record<string, number>
const cache = new Map<string, { count: number; expires: number }>()

// Look up only public repository names, only on demand. Missing counts stay unknown.
export function useStarCounts(names: string[], enabled: boolean) {
  const key = enabled ? [...new Set(names.map((n) => n.toLowerCase()))].sort().join(',') : ''
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState({ key: '', counts: {} as Counts, error: '' })
  useEffect(() => {
    if (!key) {
      setState((s) => s.key ? { key: '', counts: {}, error: '' } : s)
      return
    }
    const ctrl = new AbortController()
    async function read() {
      const counts: Counts = {}
      const pending = []
      for (const repo of key.split(',')) {
        const hit = cache.get(repo)
        if (hit && hit.expires > Date.now()) counts[repo] = hit.count
        else pending.push(repo)
      }
      let error = ''
      try {
        for (let i = 0; i < pending.length; i += 24) {
          const group = pending.slice(i, i + 24)
          const data = await api<{ stars: Counts }>(
            'repo-stars?' + new URLSearchParams({ repos: group.join(',') }), undefined,
            AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
          )
          if (ctrl.signal.aborted) return
          for (const name of group) {
            const n = data.stars?.[name]
            if (!Number.isSafeInteger(n) || n < 0) continue
            counts[name] = n
            cache.set(name, { count: n, expires: Date.now() + 600000 })
            if (cache.size > 512) cache.delete(cache.keys().next().value!)
          }
        }
      } catch (e) {
        error = e instanceof Error && e.name !== 'TimeoutError' ? e.message : '读取 Star 数超时。'
      }
      if (!ctrl.signal.aborted) setState({ key, counts, error })
    }
    void read()
    return () => ctrl.abort()
  }, [key, attempt])
  const loading = !!key && state.key !== key
  const counts: Counts = key && !loading ? state.counts : {}
  return {
    counts, loading, error: key && !loading ? state.error : '',
    missing: key && !loading ? key.split(',').length - Object.keys(counts).length : 0,
    retry() {
      setState({ key: '', counts: {}, error: '' })
      setAttempt((n) => n + 1)
    },
  }
}
