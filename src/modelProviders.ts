import { useEffect, useState } from 'react'
import { api } from './workflow'

type Provider = { id: string; label: string; model: string }
type Capabilities = { model: string; providers?: Provider[] }

export function useModelProviders(enabled = true) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    setLoading(true)
    const ctrl = new AbortController()
    api<Capabilities>('assistant', undefined, ctrl.signal)
      .then(({ providers, model }) => {
        if (!ctrl.signal.aborted)
          setProviders(providers ?? (model ? [{ id: 'model', label: 'API', model }] : []))
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : '未能读取模型配置。')
      })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => ctrl.abort()
  }, [enabled])
  const options = providers.map<[string, string]>((p) => [p.id, p.label + ' · ' + p.model])
  return { options, error, loading }
}
