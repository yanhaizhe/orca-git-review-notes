import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createAnchorFromRange, createAnchorLocator } from './anchor'
import type { ReviewThread, TextAnchor } from './types'

export const MAX_MD_BYTES = 2 * 1024 * 1024

export type DocumentHandle =
  | { ok: true; text: string; digest: () => string; locate: ReturnType<typeof createAnchorLocator> }
  | { ok: false; reason: 'tooLarge' | 'symlink' | 'unreadable' }

export function normalizeRepoRelativePath(relPath: string): string {
  const cleaned = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || p.includes('\0'))) {
    throw new Error(`Invalid repository relative path: ${relPath}`)
  }
  return parts.join('/')
}

export function validMarkdown(path: string, dir: string): boolean {
  if (
    !/\.(md|markdown)$/i.test(path) ||
    path.startsWith(dir + '/') ||
    /^(?:[a-z]:|\/)|(?:^|\/)\.git(?:\/|$)/i.test(path)
  ) {
    return false
  }
  try {
    return normalizeRepoRelativePath(path) === path
  } catch {
    return false
  }
}

export function documentFromText(text: string): DocumentHandle & { ok: true } {
  let hash: string | undefined
  let locator: ReturnType<typeof createAnchorLocator> | undefined
  const digest = () => hash ??= createHash('sha256').update(text).digest('hex')
  return {
    ok: true, text, digest,
    locate: (anchor, onCandidate) => (locator ??= createAnchorLocator(text, digest))(anchor, onCandidate)
  }
}

export async function loadDocument(root: string, file: string): Promise<DocumentHandle> {
  const path = join(root, file)
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' }
    if ((await realpath(path)) !== path) return { ok: false, reason: 'symlink' }
    if (!info.isFile()) return { ok: false, reason: 'unreadable' }
    if (info.size > MAX_MD_BYTES) return { ok: false, reason: 'tooLarge' }
    const text = await readFile(path, 'utf8')
    return documentFromText(text)
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
}

// A native selection may contain rendered text rather than raw Markdown.
// Preserve what the reader selected while taking offsets from the source.
export function enrichAnchor(doc: DocumentHandle & { ok: true }, anchor: TextAnchor): TextAnchor {
  if (!anchor.exact.trim() || anchor.prefix || anchor.suffix) return anchor
  const match = doc.locate(anchor)
  if (!match.matched || match.confidence === 'ambiguous') return anchor
  return {
    ...createAnchorFromRange(doc.text, match.startOffset, match.endOffset, anchor.baseCommit),
    exact: anchor.exact,
  }
}

/** Bind a proposal to the exact Markdown and the shared anchor, not to a guessed line. */
export function suggestionText(thread: ReviewThread, doc: DocumentHandle) {
  if (!doc.ok || !thread.anchor.exact.trim()) return null
  const match = doc.locate(thread.anchor)
  if (!match.matched || match.confidence === 'ambiguous' || match.confidence === 'line-fallback') return null
  const original = doc.text.slice(match.startOffset, match.endOffset)
  if (!original.trim() || original.length > 8192) return null
  const binding = createHash('sha256').update(JSON.stringify([thread.filePath, thread.anchor, original])).digest('hex')
  return { binding, original, digest: doc.digest() }
}

function markStaleSuggestions(thread: ReviewThread, doc: DocumentHandle) {
  if (!thread.review?.suggestions?.length) return
  const source = suggestionText(thread, doc)
  const stale = thread.review.suggestions.filter(item =>
    item.binding !== source?.binding || item.original !== source.original)
  if (stale.length) thread.staleSuggestionIds = stale.map(item => item.id)
}

// Derive the current position for display and export, without rewriting shared
// anchors on every file change. Release each document before loading the next.
export async function locateThreads(root: string, dir: string, threads: ReviewThread[]): Promise<void> {
  if (!threads.length) return
  const resolved = await realpath(root)
  const byFile = new Map<string, ReviewThread[]>()
  for (const thread of threads) {
    if (!validMarkdown(thread.filePath, dir)) {
      markStaleSuggestions(thread, { ok: false, reason: 'unreadable' })
      thread.currentLocation = { startLine: thread.anchor.startLine, endLine: thread.anchor.endLine, confidence: 'orphaned' }
      continue
    }
    const list = byFile.get(thread.filePath) ?? []
    list.push(thread)
    byFile.set(thread.filePath, list)
  }
  for (const [file, group] of byFile) {
    const doc = await loadDocument(resolved, file)
    for (const thread of group) {
      markStaleSuggestions(thread, doc)
      const { startLine, endLine, confidence } = doc.ok ? doc.locate(thread.anchor)
        : { startLine: thread.anchor.startLine, endLine: thread.anchor.endLine, confidence: 'orphaned' as const }
      if (
        confidence !== 'exact' || startLine !== thread.anchor.startLine ||
        endLine !== thread.anchor.endLine
      ) {
        thread.currentLocation = { startLine, endLine, confidence }
      }
    }
  }
}
