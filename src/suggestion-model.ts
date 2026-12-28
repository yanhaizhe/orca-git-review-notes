import { validActor } from './inbox'
import type { Suggestion } from './types'

export function validChange(original: unknown, replacement: unknown, reason: unknown) {
  return typeof original === 'string' && !!original.trim() && original.length <= 8192 &&
    typeof replacement === 'string' && replacement.length <= 8192 && replacement !== original &&
    (!replacement || !!replacement.trim()) &&
    typeof reason === 'string' && !!reason.trim() && reason.length <= 3000
}

export function validSuggestions(items: unknown): items is Suggestion[] {
  if (!Array.isArray(items)) return false
  const ids = new Set()
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        typeof item.at !== 'string' || !item.at || !validActor(item.by) ||
        !['reviewer', 'ai'].includes(item.origin) || typeof item.binding !== 'string' ||
        !/^[0-9a-f]{64}$/.test(item.binding) || !validChange(item.original, item.replacement, item.reason) ||
        !['proposed', 'accepted', 'rejected', 'withdrawn'].includes(item.status)) return false
    if (item.status === 'proposed' ? item.decision !== undefined :
        typeof item.decision?.at !== 'string' || !validActor(item.decision?.by)) return false
    ids.add(item.id)
  }
  return true
}

/** Minimal replacement block. Keep context lines outside of the change out of the preview. */
export function suggestionDiff(original: string, replacement: string) {
  const before = original.split('\n')
  const after = replacement ? replacement.split('\n') : []
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let last = 0
  while (last < before.length - start && last < after.length - start &&
         before[before.length - 1 - last] === after[after.length - 1 - last]) last++
  return [
    ...before.slice(start, before.length - last).map(line => '- ' + line),
    ...after.slice(start, after.length - last).map(line => '+ ' + line)
  ].join('\n')
}
