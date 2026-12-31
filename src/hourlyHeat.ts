import type { Issue } from './types'

export const HOUR = 3_600_000
export const SIZE = 7 * 24
export type HourSample = { at: number; counts: number[] }

export function startOfHour(now: number) {
  const local = new Date(now)
  return now - local.getMinutes() * 60_000 - local.getSeconds() * 1000 - local.getMilliseconds()
}

// Store counts only. Empty hours represent no observed updates, not GitHub-wide inactivity.
export function readSample(raw: string | null, now: number): HourSample | undefined {
  if (!raw) return
  try {
    const data = JSON.parse(raw)
    if (Number.isSafeInteger(data?.at) && data.at <= now && data.at > now - SIZE * HOUR &&
        startOfHour(data.at) === data.at && Array.isArray(data.counts) && data.counts.length === SIZE &&
        data.counts.every((n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1000)) return data
  } catch { /* Ignore corrupt browser storage. */ }
}

export function shiftHours(previous: HourSample | undefined, now: number): HourSample {
  const at = startOfHour(now)
  if (previous?.at === at) return previous
  const advance = previous ? (at - previous.at) / HOUR : SIZE
  const counts = previous && Number.isInteger(advance) && advance > 0 && advance < SIZE
    ? previous.counts.slice(advance) : []
  return { at, counts: counts.concat(Array(SIZE - counts.length).fill(0)) }
}

export function sampleHours(previous: HourSample | undefined, issues: Issue[], now: number): HourSample {
  const sample = shiftHours(previous, now)
  if (sample === previous) return sample
  const bucket = Array<number>(SIZE).fill(0)
  const seen = new Set<string>()
  for (const issue of issues) {
    const time = Date.parse(issue.updatedAt)
    const i = SIZE - 1 + Math.floor((time - sample.at) / HOUR)
    if (issue.demo || !Number.isFinite(time) || time > now || i < 0 || i >= SIZE) continue
    const key = issue.repo.toLowerCase() + '#' + issue.number
    if (seen.has(key)) continue
    seen.add(key)
    bucket[i]++
  }
  // A newly observed batch can fill gaps, but never add the same hour twice.
  return { at: sample.at, counts: sample.counts.map((n, i) => n || bucket[i]) }
}
