import type { Directory } from './SourceBrowser'
import type { Context } from './workflow'

// Recursive trees can exceed GitHub's response budget. Reuse the same commit
// for both the interactive browser and the material prepared for Codex.
export async function relatedSource(repo: string, issue: number, ref: string,
  request: <T>(path: string) => Promise<T>): Promise<Context | Directory> {
  let context: Context
  try {
    context = await request<Context>('context?' + new URLSearchParams({
      repo, number: String(issue), ...(ref && { ref }),
    }))
  } catch (error) {
    const { status, retryLater, name } = error as { status?: number; retryLater?: boolean; name?: string }
    if (name === 'AbortError' || retryLater || (status !== undefined && ![500, 502, 503, 504].includes(status)))
      throw error
    const root = await request<Directory>('tree?' + new URLSearchParams({ repo, ref, path: '' }))
    if (root.path !== '' || (ref && root.ref !== ref) || !/^[a-f0-9]{40}$/i.test(root.ref))
      throw Error('根目录与任务基线不一致。')
    return root
  }
  if ((ref && context.ref !== ref) || !/^[a-f0-9]{40}$/i.test(context.ref))
    throw Error('源码与任务基线不一致。')
  return context
}
