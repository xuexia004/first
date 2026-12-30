import type { Profile } from './accountData'

// Only fields changed in the editor participate. When the same field diverges,
// both choices still include every non-conflicting edit from either tab.
export function mergeProfileEdit(current: Profile, base: Partial<Profile>, saved: Partial<Profile>) {
  const value = { ...current }
  const other = { ...current }
  let conflict = false
  function merge<K extends keyof Profile>(key: K) {
    const edit = saved[key]
    if (edit === undefined || JSON.stringify(edit) === JSON.stringify(base[key])) return
    value[key] = edit
    if (JSON.stringify(current[key]) === JSON.stringify(base[key]) ||
        JSON.stringify(current[key]) === JSON.stringify(edit)) other[key] = edit
    else conflict = true
  }
  for (const key of Object.keys(saved) as (keyof Profile)[]) merge(key)
  return { value, other: conflict ? other : undefined }
}
