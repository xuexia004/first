// Read only the active user's instructions. Issue text cannot select an extra file.
export function sourceRequest(text: string, repo = '') {
  if (repo) text = text.replaceAll(repo, ' ')
  const path = text.match(/(?:^|[\s`"“'：:在的])((?:[\w@.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,12})(?=$|[\s`"”'，。,:：中里])/u)?.[1]
  const keyword = text.match(/(?:关键[词字]|搜索词|查找|keyword|search for)\s*[：:]?\s*[`"“'「]([^`"”'」\r\n]{1,160})[`"”'」]/i)?.[1]
    ?? text.match(/(?:关键[词字]|搜索词|keyword|search for)\s*[：:]?\s*([\w.\\{}()_-]{2,160})/i)?.[1]
  return { path, keyword }
}
