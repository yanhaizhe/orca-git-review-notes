import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, normalize, resolve, sep } from 'node:path'
import { locateThreads, normalizeRepoRelativePath } from './document'
import { categories, triage, validActor, validAssignee, validTriage } from './inbox'
import { validSuggestions } from './suggestion-model'
import { withThreadLock } from './thread-lock'
import {
  buildReplyTree,
  filterThreads,
  flattenReplyTree,
  replyExcerpt,
  sortThreadsForDisplay
} from './thread-model'
import type {
  ReviewAuthor,
  ReviewCategory,
  ReviewReply,
  ReviewMetadata,
  ReviewThread,
  StatusAction,
  StatusHistoryEntry,
  TextAnchor,
  ThreadReadIssue,
  ThreadStatus
} from './types'

export { buildReplyTree, filterThreads, flattenReplyTree, sortThreadsForDisplay }

export const DEFAULT_STORAGE_DIR = '.orca-reviews'
export const THREADS_SUBDIR = 'threads'

const THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,80}$/

export function sanitizeStorageDir(input: unknown): string {
  if (typeof input !== 'string') return DEFAULT_STORAGE_DIR
  const trimmed = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!trimmed) return DEFAULT_STORAGE_DIR
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || p.includes('\0'))) {
    return DEFAULT_STORAGE_DIR
  }
  return parts.join('/')
}

export { normalizeRepoRelativePath }

export function isValidThreadId(id: string): boolean {
  return typeof id === 'string' && THREAD_ID_RE.test(id)
}

export function generateId(prefix: 'thr' | 'rep' | 'evt' | 'sug', now = new Date()): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  const d = String(now.getUTCDate()).padStart(2, '0')
  const rand = randomBytes(4).toString('hex')
  return `${prefix}_${y}${m}${d}_${rand}`
}

export function getThreadsDirPath(workspaceRoot: string, storageDir = DEFAULT_STORAGE_DIR): string {
  const safeDir = sanitizeStorageDir(storageDir)
  const target = resolve(workspaceRoot, safeDir, THREADS_SUBDIR)
  const root = resolve(workspaceRoot)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error('Resolved threads directory escapes workspace root')
  }
  return target
}

export function getThreadFilePath(
  workspaceRoot: string,
  threadId: string,
  storageDir = DEFAULT_STORAGE_DIR
): string {
  if (!isValidThreadId(threadId)) {
    throw new Error(`Invalid thread id: ${threadId}`)
  }
  const dir = getThreadsDirPath(workspaceRoot, storageDir)
  return join(dir, `${threadId}.json`)
}

export function normalizeAuthor(input: Partial<ReviewAuthor> | undefined | null): ReviewAuthor {
  const name = typeof input?.name === 'string' && input.name.trim() ? input.name.trim() : 'Anonymous'
  const email = typeof input?.email === 'string' && input.email.trim() ? input.email.trim() : undefined
  return email ? { name, email } : { name }
}

function normalizeAnchor(raw: unknown): TextAnchor {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const exact = typeof obj.exact === 'string' ? obj.exact : ''
  const prefix = typeof obj.prefix === 'string' && obj.prefix ? obj.prefix : undefined
  const suffix = typeof obj.suffix === 'string' && obj.suffix ? obj.suffix : undefined
  const startLine =
    typeof obj.startLine === 'number' && Number.isFinite(obj.startLine) && obj.startLine >= 1
      ? Math.floor(obj.startLine)
      : 1
  const endLineRaw =
    typeof obj.endLine === 'number' && Number.isFinite(obj.endLine) && obj.endLine >= startLine
      ? Math.floor(obj.endLine)
      : startLine
  const baseCommit =
    typeof obj.baseCommit === 'string' && obj.baseCommit.trim() ? obj.baseCommit.trim() : undefined

  return {
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    startLine,
    endLine: endLineRaw,
    ...(typeof obj.startColumn === 'number' && Number.isInteger(obj.startColumn) && obj.startColumn > 0
      ? { startColumn: obj.startColumn } : {}),
    ...(typeof obj.confirmedDigest === 'string' && /^[a-f0-9]{64}$/.test(obj.confirmedDigest)
      ? { confirmedDigest: obj.confirmedDigest } : {}),
    ...(baseCommit ? { baseCommit } : {})
  }
}

function normalizeReply(raw: unknown): ReviewReply | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null
  const parentId =
    typeof obj.parentId === 'string' && obj.parentId.trim() ? obj.parentId.trim() : null
  const body = typeof obj.body === 'string' ? obj.body : ''
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : new Date(0).toISOString()
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : undefined
  const deleted = obj.deleted === true ? true : undefined
  return {
    id: obj.id.trim(),
    parentId,
    author: normalizeAuthor(obj.author as Partial<ReviewAuthor>),
    body,
    createdAt,
    ...(updatedAt ? { updatedAt } : {}),
    ...(deleted ? { deleted: true } : {})
  }
}

function normalizeStatusEntry(raw: unknown): StatusHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const action = obj.action
  if (action !== 'opened' && action !== 'resolved' && action !== 'reopened') return null
  const at = typeof obj.at === 'string' && obj.at ? obj.at : new Date(0).toISOString()
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim()
      : `evt_${action}_${at.replace(/[^0-9]/g, '').slice(0, 14)}`
  const note = typeof obj.note === 'string' && obj.note.trim() ? obj.note.trim() : undefined
  return {
    id,
    action,
    by: normalizeAuthor(obj.by as Partial<ReviewAuthor>),
    at,
    ...(typeof obj.replyId === 'string' && obj.replyId ? { replyId: obj.replyId } : {}),
    ...(note ? { note } : {})
  }
}

function validReview(value: unknown): value is ReviewMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const review = value as ReviewMetadata
  if (typeof review.updatedAt !== 'string' || !review.updatedAt) return false
  if (review.suggestions !== undefined && !validSuggestions(review.suggestions)) return false
  if (review.triage !== undefined && !validTriage(review.triage)) return false
  if (review.anchorHistory !== undefined && (!Array.isArray(review.anchorHistory) ||
    !review.anchorHistory.every(entry => entry && typeof entry.filePath === 'string' &&
      validActor(entry.by) && typeof entry.at === 'string' &&
      typeof entry.anchor?.exact === 'string' && Number.isInteger(entry.anchor.startLine) &&
      Number.isInteger(entry.anchor.endLine)))) return false
  return true
}

export function parseReviewThread(raw: unknown): ReviewThread | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1 && obj.schemaVersion !== 2) return null
  if (obj.schemaVersion === 2 ? !validReview(obj.review) : obj.review !== undefined) return null
  if (typeof obj.id !== 'string' || !isValidThreadId(obj.id.trim())) return null
  if (typeof obj.filePath !== 'string' || !obj.filePath.trim()) return null

  let filePath: string
  try {
    filePath = normalizeRepoRelativePath(obj.filePath)
  } catch {
    return null
  }

  const status: ThreadStatus = obj.status === 'resolved' ? 'resolved' : 'open'
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : new Date(0).toISOString()
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : createdAt
  const body = typeof obj.body === 'string' ? obj.body : ''
  const deletedReplyIds = Array.isArray(obj.deletedReplyIds)
    ? [...new Set(obj.deletedReplyIds.filter((id): id is string => typeof id === 'string' && !!id))].sort()
    : []

  const repliesRaw = Array.isArray(obj.replies) ? obj.replies : []
  const replies: ReviewReply[] = []
  const seenReplyIds = new Set<string>()
  for (const item of repliesRaw) {
    const parsed = normalizeReply(item)
    if (parsed && !seenReplyIds.has(parsed.id)) {
      seenReplyIds.add(parsed.id)
      replies.push(parsed)
    }
  }
  replies.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))

  const historyRaw = Array.isArray(obj.statusHistory) ? obj.statusHistory : []
  const statusHistory: StatusHistoryEntry[] = []
  const seenEventIds = new Set<string>()
  for (const item of historyRaw) {
    const parsed = normalizeStatusEntry(item)
    if (parsed && !seenEventIds.has(parsed.id)) {
      seenEventIds.add(parsed.id)
      statusHistory.push(parsed)
    }
  }
  statusHistory.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))

  return {
    schemaVersion: obj.schemaVersion === 2 ? 2 : 1,
    ...(obj.schemaVersion === 2 ? { review: obj.review as ReviewMetadata } : {}),
    id: obj.id.trim(),
    filePath,
    status,
    createdAt,
    updatedAt,
    author: normalizeAuthor(obj.author as Partial<ReviewAuthor>),
    anchor: normalizeAnchor(obj.anchor),
    body,
    ...(typeof obj.bodyUpdatedAt === 'string' ? { bodyUpdatedAt: obj.bodyUpdatedAt } : {}),
    replies,
    ...(deletedReplyIds.length ? { deletedReplyIds } : {}),
    statusHistory
  }
}

export function serializeReviewThread(thread: ReviewThread): string {
  const normalized = parseReviewThread(thread)
  if (!normalized) {
    throw new Error(`Cannot serialize invalid thread: ${thread.id}`)
  }
  return `${JSON.stringify(normalized, null, 2)}\n`
}

// Keep deleted ancestors only when a surviving descendant still needs them.
// Walking from live nodes also handles an entire deleted chain in one pass.
function pruneReplies(replies: ReviewReply[], removed: Set<string>) {
  const byId = new Map(replies.map(r => [r.id, r]))
  const keep = new Set<string>()
  for (const reply of replies) {
    if (reply.deleted || removed.has(reply.id)) continue
    let node: ReviewReply | undefined = reply
    while (node && !keep.has(node.id)) {
      keep.add(node.id)
      node = node.parentId ? byId.get(node.parentId) : undefined
    }
  }
  const retained: ReviewReply[] = []
  for (const reply of replies) {
    if (!keep.has(reply.id)) removed.add(reply.id)
    else if (removed.has(reply.id)) retained.push({ ...reply, body: '', deleted: true })
    else retained.push(reply)
  }
  return { replies: retained, deletedReplyIds: [...removed].sort() }
}

// Only generated excerpts are linked. A user's free-form historical note is independent.
function refreshExcerpts(history: StatusHistoryEntry[], replies: ReviewReply[]) {
  const live = new Map(replies.filter(r => !r.deleted).map(r => [r.id, r.body]))
  return history.map(entry => {
    if (!entry.replyId) return entry
    const body = live.get(entry.replyId)
    const { note: _old, ...rest } = entry
    return body ? { ...rest, note: replyExcerpt(body, 80) } : rest
  })
}

/**
 * Merge snapshots by entity ID. A reply or status change does not edit the root body.
 */
export function mergeReviewThreads(disk: ReviewThread, incoming: ReviewThread): ReviewThread {
  const replyMap = new Map<string, ReviewReply>()
  for (const r of disk.replies) {
    replyMap.set(r.id, r)
  }
  for (const r of incoming.replies) {
    const prev = replyMap.get(r.id)
    if (!prev) {
      replyMap.set(r.id, r)
    } else {
      const prevTime = prev.updatedAt ?? prev.createdAt
      const nextTime = r.updatedAt ?? r.createdAt
      const wins = nextTime > prevTime || (nextTime === prevTime && JSON.stringify(r) > JSON.stringify(prev))
      if (r.deleted !== prev.deleted ? r.deleted : wins) {
        replyMap.set(r.id, r)
      }
    }
  }
  const { replies: mergedReplies, deletedReplyIds } = pruneReplies(
    [...replyMap.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    new Set([...(disk.deletedReplyIds ?? []), ...(incoming.deletedReplyIds ?? [])])
  )

  const historyMap = new Map<string, StatusHistoryEntry>()
  for (const e of disk.statusHistory) {
    historyMap.set(e.id, e)
  }
  for (const e of incoming.statusHistory) {
    const prior = historyMap.get(e.id)
    if (!prior || JSON.stringify(e) > JSON.stringify(prior)) historyMap.set(e.id, e)
  }
  const mergedHistory = Array.from(historyMap.values()).sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
  )

  const latest = incoming.updatedAt > disk.updatedAt ||
    (incoming.updatedAt === disk.updatedAt && incoming.filePath > disk.filePath) ? incoming : disk
  const latestEvent = mergedHistory[mergedHistory.length - 1]
  const derivedStatus: ThreadStatus = latestEvent
    ? latestEvent.action === 'resolved'
      ? 'resolved'
      : 'open'
    : latest.status

  const incomingTime = incoming.bodyUpdatedAt ?? incoming.createdAt
  const diskTime = disk.bodyUpdatedAt ?? disk.createdAt
  const newer = incomingTime > diskTime || (incomingTime === diskTime && incoming.body > disk.body)
    ? incoming : disk
  const timestamps = [
    disk.updatedAt,
    incoming.updatedAt,
    ...mergedReplies.map((r) => r.updatedAt ?? r.createdAt),
    ...mergedHistory.map((e) => e.at)
  ].sort()
  const maxUpdatedAt = timestamps[timestamps.length - 1] ?? newer.updatedAt

  // A reply on a stale v1 snapshot cannot discard a newer shared extension.
  const metadata = [disk, incoming].filter(t => t.review).sort((a, b) =>
    a.review!.updatedAt.localeCompare(b.review!.updatedAt) ||
    JSON.stringify(a.review).localeCompare(JSON.stringify(b.review))).at(-1)
  return {
    schemaVersion: metadata ? 2 : 1,
    ...(metadata ? { review: metadata.review } : {}),
    id: disk.id,
    filePath: (metadata ?? latest).filePath,
    status: derivedStatus,
    createdAt: disk.createdAt <= incoming.createdAt ? disk.createdAt : incoming.createdAt,
    updatedAt: maxUpdatedAt,
    author: disk.author,
    anchor: (metadata ?? newer).anchor,
    body: newer.body,
    ...(newer.bodyUpdatedAt ? { bodyUpdatedAt: newer.bodyUpdatedAt } : {}),
    replies: mergedReplies,
    ...(deletedReplyIds.length ? { deletedReplyIds } : {}),
    statusHistory: refreshExcerpts(mergedHistory, mergedReplies)
  }
}

export function createThreadRecord(params: {
  filePath: string
  author: ReviewAuthor
  anchor: TextAnchor
  body: string
  now?: Date
}): ReviewThread {
  const now = params.now ?? new Date()
  const iso = now.toISOString()
  const id = generateId('thr', now)
  const author = normalizeAuthor(params.author)
  const filePath = normalizeRepoRelativePath(params.filePath)
  const body = params.body.trim()
  if (!body) {
    throw new Error('Review note body cannot be empty')
  }
  return {
    schemaVersion: 1,
    id,
    filePath,
    status: 'open',
    createdAt: iso,
    updatedAt: iso,
    author,
    anchor: normalizeAnchor(params.anchor),
    body,
    replies: [],
    statusHistory: [
      {
        id: generateId('evt', now),
        action: 'opened',
        by: author,
        at: iso
      }
    ]
  }
}

function monotonicIso(now: Date, previousTimestamps: readonly string[]): string {
  let ms = now.getTime()
  for (const ts of previousTimestamps) {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed) && parsed >= ms) {
      ms = parsed + 1
    }
  }
  return new Date(ms).toISOString()
}

/** Lazily upgrade only when using an extension. Keep unrecognized v2 keys intact. */
export function updateMetadata(
  thread: ReviewThread, change: (at: string) => Partial<ReviewMetadata>, now = new Date()
): ReviewThread {
  const updatedAt = monotonicIso(now, [thread.updatedAt, thread.review?.updatedAt ?? ''])
  return {
    ...thread, schemaVersion: 2, updatedAt,
    review: { ...thread.review, ...change(updatedAt), updatedAt }
  }
}

export function setTriage(
  thread: ReviewThread, assignee: ReviewAuthor | null, category: ReviewCategory, by: ReviewAuthor
): ReviewThread {
  if (!validAssignee(assignee) || !categories.includes(category)) throw new Error('Invalid assignee or category.')
  const previous = triage(thread)
  const owner = assignee && normalizeAuthor(assignee)
  if (previous.category === category && previous.assignee?.name === owner?.name &&
      previous.assignee?.email === owner?.email) return thread
  return updateMetadata(thread, at => ({
    triage: [...(thread.review?.triage ?? []), { id: generateId('evt'), at, by, assignee: owner, category }]
  }))
}

export function relocateThread(
  thread: ReviewThread, filePath: string, anchor: TextAnchor, author: ReviewAuthor
): ReviewThread {
  const updated = updateMetadata(thread, at => ({
    anchorHistory: [...(thread.review?.anchorHistory ?? []), {
      at, by: author, filePath: thread.filePath, anchor: thread.anchor
    }]
  }))
  return { ...updated, filePath: normalizeRepoRelativePath(filePath), anchor }
}

export function addReplyToThread(
  thread: ReviewThread,
  params: {
    parentId?: string | null
    author: ReviewAuthor
    body: string
    now?: Date
    replyId?: string
    resolve?: boolean
  }
): { thread: ReviewThread; reply: ReviewReply } {
  const body = params.body.trim()
  if (!body) {
    throw new Error('Reply body cannot be empty')
  }
  const now = params.now ?? new Date()
  const iso = monotonicIso(now, [thread.updatedAt, ...thread.replies.map((r) => r.createdAt)])
  const parentId = params.parentId ?? null
  const author = normalizeAuthor(params.author)
  if (params.replyId) {
    const existing = thread.replies.find(r => r.id === params.replyId)
    if (existing && !existing.deleted && existing.body === body && existing.parentId === parentId &&
        existing.author.name === author.name && existing.author.email === author.email) {
      // A lost response can be retried after the thread has already been reopened.
      return { thread, reply: existing }
    }
    if (existing || thread.deletedReplyIds?.includes(params.replyId)) {
      throw new Error('This reply has already been changed or deleted. Refresh before retrying.')
    }
  }
  if (parentId && !thread.replies.some((r) => r.id === parentId && !r.deleted)) {
    throw new Error('Parent reply no longer exists')
  }
  const reply: ReviewReply = {
    id: params.replyId ?? generateId('rep', now),
    parentId,
    author,
    body,
    createdAt: iso
  }
  const next = { ...thread, updatedAt: iso, replies: [...thread.replies, reply] }
  if (!params.resolve) return { reply, thread: next }
  return {
    reply,
    thread: transitionThreadStatus(next, 'resolved', params.author, replyExcerpt(body, 80), now, reply.id)
  }
}

export function editReplyInThread(
  thread: ReviewThread,
  replyId: string,
  body: string,
  now = new Date()
): ReviewThread {
  const trimmed = body.trim()
  if (!trimmed) {
    throw new Error('Reply body cannot be empty')
  }
  const iso = monotonicIso(now, [thread.updatedAt])
  let found = false
  const replies = thread.replies.map((r) => {
    if (r.id !== replyId || r.deleted) return r
    found = true
    return {
      ...r,
      body: trimmed,
      updatedAt: iso,
      deleted: undefined
    }
  })
  if (!found) {
    throw new Error(`Reply not found: ${replyId}`)
  }
  return {
    ...thread,
    updatedAt: iso,
    replies,
    statusHistory: refreshExcerpts(thread.statusHistory, replies)
  }
}

export function deleteReplyInThread(
  thread: ReviewThread,
  replyId: string,
  now = new Date()
): ReviewThread {
  const exists = thread.replies.some((r) => r.id === replyId)
  if (!exists) {
    throw new Error(`Reply not found: ${replyId}`)
  }
  const iso = monotonicIso(now, [thread.updatedAt])
  const { replies, deletedReplyIds } = pruneReplies(
    thread.replies.map(r => r.id === replyId ? { ...r, body: '', deleted: true, updatedAt: iso } : r),
    new Set(thread.deletedReplyIds ?? [])
  )
  return {
    ...thread,
    updatedAt: iso,
    ...(deletedReplyIds.length ? { deletedReplyIds } : {}),
    replies,
    statusHistory: refreshExcerpts(thread.statusHistory, replies)
  }
}

export function updateThreadBody(
  thread: ReviewThread,
  body: string,
  now = new Date()
): ReviewThread {
  const trimmed = body.trim()
  if (!trimmed) {
    throw new Error('Review note body cannot be empty')
  }
  const iso = monotonicIso(now, [thread.updatedAt])
  return {
    ...thread,
    body: trimmed,
    updatedAt: iso,
    bodyUpdatedAt: iso
  }
}

export function updateThreadFilePath(
  thread: ReviewThread,
  nextFilePath: string,
  now = new Date()
): ReviewThread {
  const normalized = normalizeRepoRelativePath(nextFilePath)
  if (normalized === thread.filePath) return thread
  const iso = monotonicIso(now, [thread.updatedAt])
  return {
    ...thread,
    filePath: normalized,
    updatedAt: iso
  }
}

export function transitionThreadStatus(
  thread: ReviewThread,
  nextStatus: ThreadStatus,
  by: ReviewAuthor,
  note?: string,
  now = new Date(),
  replyId?: string
): ReviewThread {
  if (thread.status === nextStatus) {
    return thread
  }
  const iso = monotonicIso(
    now,
    [thread.updatedAt, ...thread.statusHistory.map((e) => e.at)]
  )
  const action: StatusAction = nextStatus === 'resolved' ? 'resolved' : 'reopened'
  const entry: StatusHistoryEntry = {
    id: generateId('evt', now),
    action,
    by: normalizeAuthor(by),
    at: iso,
    ...(replyId ? { replyId } : {}),
    ...(note?.trim() ? { note: note.trim() } : {})
  }
  return {
    ...thread,
    status: nextStatus,
    updatedAt: iso,
    statusHistory: [...thread.statusHistory, entry]
  }
}

function missing(err: unknown): boolean {
  return (err as { code?: string })?.code === 'ENOENT'
}

// A checkout may contain symlinks, including a link to another workspace.
// Check every component before reading a discussion or creating its lock.
async function checkStorage(root: string, storageDir: string): Promise<void> {
  let current = root
  const parts = sanitizeStorageDir(storageDir).split('/')
  if (parts.some(p => p.toLowerCase() === '.git')) throw new Error('Invalid review folder')
  for (const part of [...parts, THREADS_SUBDIR]) {
    current = join(current, part)
    try {
      if (!(await lstat(current)).isDirectory()) throw new Error('Unsafe review folder')
    } catch (err) {
      if (missing(err)) return
      throw err
    }
  }
}

class InvalidThreadFile extends Error {
  readonly reason: ThreadReadIssue['reason']

  constructor(reason: ThreadReadIssue['reason'], fileName: string) {
    super(`Cannot read review file ${fileName} (${reason})`)
    this.reason = reason
  }
}

// Do not normalize an unrecognized or damaged file into a new, incomplete thread.
function decodeThread(raw: string, name: string): ReviewThread {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new InvalidThreadFile('invalidJson', name)
  }
  if (data?.schemaVersion !== undefined && data.schemaVersion !== 1 && data.schemaVersion !== 2) {
    throw new InvalidThreadFile('unsupportedVersion', name)
  }
  const thread = parseReviewThread(data)
  if (!thread || thread.id + '.json' !== name ||
      typeof data.body !== 'string' || !data.body.trim() ||
      !data.anchor || typeof data.anchor.exact !== 'string' ||
      !['open', 'resolved'].includes(data.status) ||
      !Array.isArray(data.replies) || thread.replies.length !== data.replies.length ||
      !Array.isArray(data.statusHistory) || thread.statusHistory.length !== data.statusHistory.length ||
      (data.deletedReplyIds !== undefined && (!Array.isArray(data.deletedReplyIds) ||
        data.deletedReplyIds.length !== (thread.deletedReplyIds?.length ?? 0)))) {
    throw new InvalidThreadFile('invalidThread', name)
  }
  return thread
}

export function hasConflictMarkers(raw: string): boolean {
  return /^<<<<<<< /m.test(raw) && /^=======$/m.test(raw) && /^>>>>>>> /m.test(raw)
}

/** Extract ours and theirs text from Git 2-way or diff3 conflict markers. */
export function parseConflictSides(raw: string): { ours: string; theirs: string } | null {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const ours: string[] = []
  const theirs: string[] = []
  let state: 'normal' | 'ours' | 'base' | 'theirs' = 'normal'
  let blocks = 0

  for (const line of lines) {
    if (line.startsWith('<<<<<<< ')) {
      if (state !== 'normal') return null
      state = 'ours'
      blocks++
    } else if (line.startsWith('||||||| ')) {
      if (state !== 'ours') return null
      state = 'base'
    } else if (line === '=======') {
      if (state !== 'ours' && state !== 'base') return null
      state = 'theirs'
    } else if (line.startsWith('>>>>>>> ')) {
      if (state !== 'theirs') return null
      state = 'normal'
    } else if (state === 'normal') {
      ours.push(line)
      theirs.push(line)
    } else if (state === 'ours') {
      ours.push(line)
    } else if (state === 'theirs') {
      theirs.push(line)
    }
  }

  if (state !== 'normal' || blocks === 0) return null
  return { ours: ours.join('\n'), theirs: theirs.join('\n') }
}

export async function readAllThreadsFromDisk(
  workspaceRoot: string,
  storageDir = DEFAULT_STORAGE_DIR,
  issues: ThreadReadIssue[] = [],
  mode: 'display' | 'raw' = 'display'
): Promise<ReviewThread[]> {
  const dir = getThreadsDirPath(workspaceRoot, storageDir)
  const relativeDir = sanitizeStorageDir(storageDir) + '/' + THREADS_SUBDIR
  let entries: string[]
  try {
    await checkStorage(workspaceRoot, storageDir)
    entries = await readdir(dir)
  } catch (err) {
    if (!missing(err)) issues.push({ path: relativeDir, reason: 'unreadable' })
    return []
  }
  const threads: ReviewThread[] = []
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue
    let raw: string | null = null
    try {
      raw = await readIfPresent(join(dir, name))
      if (raw !== null) threads.push(decodeThread(raw, name))
    } catch (err) {
      if (!missing(err)) {
        const reason = err instanceof InvalidThreadFile ? err.reason : 'unreadable'
        const conflict = reason === 'invalidJson' && raw !== null && hasConflictMarkers(raw)
        issues.push({
          path: relativeDir + '/' + name,
          reason,
          ...(conflict ? { conflict: true } : {})
        })
      }
    }
  }
  if (mode === 'display') await locateThreads(workspaceRoot, sanitizeStorageDir(storageDir), threads)
  return sortThreadsForDisplay(threads)
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular review file')
    return await readFile(path, 'utf8')
  } catch (err) {
    if (missing(err)) return null
    throw err
  }
}

export async function readThreadFromDisk(
  workspaceRoot: string,
  threadId: string,
  storageDir = DEFAULT_STORAGE_DIR
): Promise<ReviewThread | null> {
  await checkStorage(workspaceRoot, storageDir)
  const raw = await readIfPresent(getThreadFilePath(workspaceRoot, threadId, storageDir))
  return raw === null ? null : decodeThread(raw, threadId + '.json')
}

// The lock only coordinates plugin instances. Revalidate the user-visible
// workspace after any wait, then compare the bytes last read from disk.
type BeforeCommit = () => Promise<void>

async function commitChange(
  path: string, raw: string | null, next: ReviewThread | null, beforeCommit?: BeforeCommit
) {
  const verify = async () => {
    await beforeCommit?.()
    if ((await readIfPresent(path)) !== raw) {
      throw Object.assign(new Error('Review file changed on disk. Refresh and retry.'), { code: 'conflict' })
    }
  }
  if (!next) {
    await verify()
    await rm(path)
    return
  }
  const content = serializeReviewThread(next)
  const tmp = path + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    await writeFile(tmp, content, 'utf8')
    await verify()
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function changeThread<T extends ReviewThread | null>(
  root: string,
  id: string,
  storageDir: string,
  change: (current: ReviewThread | null) => T,
  beforeCommit?: BeforeCommit
): Promise<T> {
  const path = getThreadFilePath(root, id, storageDir)
  await checkStorage(root, storageDir)
  await mkdir(getThreadsDirPath(root, storageDir), { recursive: true })
  return withThreadLock(path, async () => {
    const raw = await readIfPresent(path)
    const current = raw === null ? null : decodeThread(raw, id + '.json')
    const next = change(current)
    if (next === current) return next
    if (next && next.id !== id) throw new Error('Cannot change review thread ID')

    await commitChange(path, raw, next, beforeCommit)
    return next
  })
}

export function writeThreadToDisk(
  root: string,
  thread: ReviewThread,
  storageDir = DEFAULT_STORAGE_DIR,
  beforeCommit?: BeforeCommit
): Promise<ReviewThread> {
  return changeThread(root, thread.id, storageDir, disk =>
    disk ? mergeReviewThreads(disk, thread) : thread, beforeCommit)
}

/** Retrying a native import must never merge over an existing discussion. */
export function insertThreadOnce(
  root: string, thread: ReviewThread, storageDir: string, beforeCommit?: BeforeCommit
): Promise<ReviewThread> {
  return changeThread(root, thread.id, storageDir, (disk) => disk ?? thread, beforeCommit)
}

export function mutateThreadOnDisk(
  root: string,
  id: string,
  storageDir: string,
  update: (thread: ReviewThread) => ReviewThread,
  beforeCommit?: BeforeCommit
): Promise<ReviewThread> {
  return changeThread(root, id, storageDir, (current) => {
    if (!current) throw new Error(`Thread not found: ${id}`)
    return update(current)
  }, beforeCommit)
}

export async function deleteThreadFromDisk(
  root: string,
  id: string,
  storageDir = DEFAULT_STORAGE_DIR,
  beforeDelete?: (current: ReviewThread) => void,
  beforeCommit?: BeforeCommit
): Promise<void> {
  await changeThread(root, id, storageDir, (current) => {
    if (current) beforeDelete?.(current)
    return null
  }, beforeCommit)
}

// A two-way union is lossless for independent additions. Timestamps do not
// establish which edit a reviewer intended to keep when the same field diverges.
function requireSafeUnion(a: ReviewThread, b: ReviewThread) {
  const conflict = () => {
    throw Object.assign(new Error('Both sides changed the same review content. Resolve the file manually.'), {
      code: 'manual_merge'
    })
  }
  if (a.body !== b.body || a.filePath !== b.filePath || a.createdAt !== b.createdAt ||
      JSON.stringify(a.author) !== JSON.stringify(b.author) ||
      JSON.stringify(a.anchor) !== JSON.stringify(b.anchor)) conflict()
  const replies = new Map(a.replies.map(r => [r.id, r]))
  if (JSON.stringify(a.review) !== JSON.stringify(b.review)) conflict()
  const removedA = new Set(a.deletedReplyIds)
  const removedB = new Set(b.deletedReplyIds)
  for (const reply of b.replies) {
    const existing = replies.get(reply.id)
    if (!reply.deleted && removedA.has(reply.id)) conflict()
    if (existing && (existing.body !== reply.body || existing.parentId !== reply.parentId ||
        existing.deleted !== reply.deleted || existing.createdAt !== reply.createdAt ||
        JSON.stringify(existing.author) !== JSON.stringify(reply.author))) conflict()
  }
  if (a.replies.some(r => !r.deleted && removedB.has(r.id))) conflict()
  // A single branch may have added a status transition. Conflicting decisions
  // from both branches cannot be ordered by comparing their local clocks.
  const events = new Map(a.statusHistory.map(e => [e.id, e]))
  const otherIds = new Set(b.statusHistory.map(e => e.id))
  const aOnly = a.statusHistory.some(e => !otherIds.has(e.id))
  const bOnly = b.statusHistory.some(e => !events.has(e.id))
  if (a.status !== b.status && aOnly === bOnly) conflict()
  for (const side of [a, b]) {
    const last = side.statusHistory.at(-1)
    if (last && (last.action === 'resolved') !== (side.status === 'resolved')) conflict()
  }
  for (const event of b.statusHistory) {
    const existing = events.get(event.id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(event)) conflict()
  }
}

function prepareMerge(raw: string, threadId: string, expectedVersion?: string) {
  const version = createHash('sha256').update(raw).digest('hex')
  if (expectedVersion !== undefined && version !== expectedVersion) {
    throw Object.assign(new Error('Conflict changed. Preview the file again.'), { code: 'conflict' })
  }
  const name = threadId + '.json'
  const sides = parseConflictSides(raw)
  if (!sides) throw new Error(`No valid Git conflict markers found in ${name}`)
  const ours = decodeThread(sides.ours, name)
  const theirs = decodeThread(sides.theirs, name)
  requireSafeUnion(ours, theirs)
  return { thread: mergeReviewThreads(ours, theirs), version }
}

export async function previewConflictFileOnDisk(root: string, threadId: string, storageDir = DEFAULT_STORAGE_DIR) {
  const path = getThreadFilePath(root, threadId, storageDir)
  await checkStorage(root, storageDir)
  const raw = await readIfPresent(path)
  if (raw === null) throw new Error(`Thread not found: ${threadId}`)
  return prepareMerge(raw, threadId)
}

export async function resolveConflictFileOnDisk(
  root: string,
  threadId: string,
  storageDir = DEFAULT_STORAGE_DIR,
  expectedVersion?: string,
  beforeCommit?: BeforeCommit
): Promise<ReviewThread> {
  const path = getThreadFilePath(root, threadId, storageDir)
  await checkStorage(root, storageDir)
  return withThreadLock(path, async () => {
    const raw = await readIfPresent(path)
    if (raw === null) throw new Error(`Thread not found: ${threadId}`)
    const { thread: merged } = prepareMerge(raw, threadId, expectedVersion)
    await commitChange(path, raw, merged, beforeCommit)
    return merged
  })
}

export function normalizePathSeparators(input: string): string {
  return normalize(input).replace(/\\/g, '/')
}
