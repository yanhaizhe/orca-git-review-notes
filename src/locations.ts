import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { buildLineStarts, createAnchorFromRange, offsetToLine } from './anchor'
import { loadDocument, validMarkdown } from './document'
import type { LocationPreview, LocationQuery, MigrationPreview, MigrationResult, Passage } from './protocol'
import {
  isValidThreadId, mutateThreadOnDisk, readAllThreadsFromDisk, readThreadFromDisk,
  relocateThread, serializeReviewThread
} from './store'
import { replyExcerpt } from './thread-model'
import type { ReviewAuthor, ReviewThread } from './types'

export const CANDIDATES_PER_PAGE = 4
const MAX_PASSAGE = 8192

export function threadVersion(thread: ReviewThread): string {
  return createHash('sha256').update(serializeReviewThread(thread)).digest('hex')
}

export async function checkedDocument(root: string, dir: string, file: string, expected?: string) {
  if (!validMarkdown(file, dir)) throw new Error('Invalid Markdown path')
  const doc = await loadDocument(await realpath(root), file)
  if (!doc.ok) throw new Error('Markdown file unavailable. Refresh and choose a readable document.')
  if (expected !== undefined && doc.digest() !== expected) {
    throw new Error('Markdown changed. Preview again before saving.')
  }
  return doc
}

function context(text: string, start: number, end: number) {
  return [
    text.slice(Math.max(0, start - 76), start), '【',
    replyExcerpt(text.slice(start, end), 220), '】', text.slice(end, end + 76)
  ].join('')
}

export async function previewLocation(root: string, dir: string, input: LocationQuery): Promise<LocationPreview> {
  const thread = await readThreadFromDisk(root, input.threadId, dir)
  if (!thread) throw new Error('Thread not found')
  const doc = await checkedDocument(root, dir, thread.filePath)
  const lines = buildLineStarts(doc.text)
  const page = input.lines ? 0 : input.page ?? 0
  if (!Number.isSafeInteger(page) || page < 0) throw new Error('Invalid page')
  let total = 0
  const candidates: Passage[] = []
  const collect = (start: number, end: number) => {
    const index = total++
    if (Math.floor(index / CANDIDATES_PER_PAGE) !== page) return
    candidates.push({
      start, end, line: offsetToLine(lines, start), endLine: offsetToLine(lines, end - 1),
      excerpt: context(doc.text, start, end)
    })
  }
  const match = doc.locate(thread.anchor, input.lines ? undefined : collect)
  if (input.lines) {
    const { start, end } = input.lines
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || start > end || end > lines.length) {
      throw new Error('Choose valid line numbers within this document.')
    }
    const offset = lines[start - 1]
    const text = doc.text.slice(offset, lines[end] ?? doc.text.length).replace(/\r?\n$/, '')
    if (!text.trim() || text.length > MAX_PASSAGE) throw new Error('Select a nonempty passage up to 8192 characters.')
    collect(offset, offset + text.length)
  }
  const { startLine, endLine, confidence } = match
  const point = match.matched ? match.startOffset : lines[Math.min(lines.length, startLine) - 1]
  const nearby = offsetToLine(lines, point)
  const from = Math.max(1, nearby - 2)
  const display = lines.slice(from - 1, nearby + 2).map((offset, i) => {
    const line = from + i
    const end = lines[line] ?? doc.text.length
    const pos = line === nearby ? Math.max(offset, point - 120) : offset
    return 'L' + line + '  ' + (pos > offset ? '…' : '') + doc.text.slice(pos, Math.min(pos + 420, end)).trimEnd() +
      (end - pos > 420 ? '…' : '')
  })
  return {
    threadId: thread.id, filePath: thread.filePath, version: threadVersion(thread), digest: doc.digest(),
    ...(input.lines ? { selectedText: doc.text.slice(candidates[0].start, candidates[0].end) } : {}),
    current: { startLine, endLine, confidence }, context: display.join('\n'), candidates, total, page
  }
}

type Target = { root: string; dir: string; author: ReviewAuthor; checkActive: () => Promise<void> }

export async function reanchor(
  { root, dir, author, checkActive }: Target,
  input: Pick<LocationPreview, 'threadId' | 'filePath' | 'digest' | 'version'> & Pick<Passage, 'start' | 'end'>,
  headCommit: string | null
) {
  const { start, end, digest, filePath } = input
  if (!digest || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end <= start || end - start > MAX_PASSAGE) throw new Error('Invalid passage')
  const doc = await checkedDocument(root, dir, filePath, digest)
  if (end > doc.text.length || !doc.text.slice(start, end).trim()) throw new Error('Invalid passage')
  const anchor = { ...createAnchorFromRange(doc.text, start, end, headCommit ?? undefined), confirmedDigest: digest }
  return mutateThreadOnDisk(root, input.threadId, dir, thread => {
    if (thread.filePath !== filePath || threadVersion(thread) !== input.version) {
      throw new Error('Discussion changed. Preview again before saving.')
    }
    return relocateThread(thread, filePath, anchor, author)
  }, async () => {
    await checkedDocument(root, dir, filePath, digest)
    await checkActive()
  })
}

export async function previewMigration(
  root: string, dir: string, fromFilePath: string, toFilePath: string, threadId?: string
): Promise<MigrationPreview> {
  if (fromFilePath === toFilePath) throw new Error('Choose a different Markdown file.')
  const doc = await checkedDocument(root, dir, toFilePath)
  const threads = (await readAllThreadsFromDisk(root, dir, [], 'raw')).filter(thread =>
    thread.filePath === fromFilePath && (!threadId || thread.id === threadId))
  if (!threads.length) throw new Error('No matching discussions. Refresh and try again.')
  return {
    fromFilePath, toFilePath, digest: doc.digest(),
    items: threads.map(thread => {
      const { startLine, endLine, confidence, matched, startOffset, endOffset } = doc.locate(thread.anchor)
      return {
        id: thread.id, version: threadVersion(thread), location: { startLine, endLine, confidence },
        quote: replyExcerpt(thread.anchor.exact, 120),
        excerpt: matched ? context(doc.text, startOffset, endOffset) : ''
      }
    })
  }
}

export async function migrate(
  { root, dir, author, checkActive }: Target,
  input: Pick<MigrationPreview, 'fromFilePath' | 'toFilePath' | 'digest'> & { items: Array<{ id: string; version: string }> }
): Promise<MigrationResult> {
  const { fromFilePath, toFilePath, digest, items } = input
  if (fromFilePath === toFilePath || !digest || !Array.isArray(items) || !items.length ||
      items.some(item => !item?.version || !isValidThreadId(item.id)) ||
      new Set(items.map(item => item.id)).size !== items.length) throw new Error('Preview the migration first.')
  await checkedDocument(root, dir, toFilePath, digest)
  const results: MigrationResult['results'] = []
  for (const item of items) {
    try {
      let skipped = false
      await mutateThreadOnDisk(root, item.id, dir, current => {
        if (current.filePath !== fromFilePath || threadVersion(current) !== item.version) {
          skipped = true
          return current
        }
        return relocateThread(current, toFilePath, current.anchor, author)
      }, async () => {
        await checkedDocument(root, dir, toFilePath, digest)
        await checkActive()
      })
      results.push({ id: item.id, status: skipped ? 'skipped' : 'moved' })
    } catch (error) {
      results.push({ id: item.id, status: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { results, migrated: results.filter(item => item.status === 'moved').length }
}
