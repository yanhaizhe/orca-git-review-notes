import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, normalize, resolve, sep } from 'node:path'
import { withThreadLock } from './thread-lock'
import {
  buildReplyTree,
  filterThreads,
  flattenReplyTree,
  sortThreadsForDisplay
} from './thread-model'
import type {
  ReviewAuthor,
  ReviewReply,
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

export function normalizeRepoRelativePath(relPath: string): string {
  const cleaned = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || p.includes('\0'))) {
    throw new Error(`Invalid repository relative path: ${relPath}`)
  }
  return parts.join('/')
}

export function isValidThreadId(id: string): boolean {
  return THREAD_ID_RE.test(id)
}

export function generateId(prefix: 'thr' | 'rep' | 'evt', now = new Date()): string {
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
    ...(note ? { note } : {})
  }
}

export function parseReviewThread(raw: unknown): ReviewThread | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) return null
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
    schemaVersion: 1,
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
      if (r.deleted || (!prev.deleted && nextTime >= prevTime)) {
        replyMap.set(r.id, r)
      }
    }
  }
  const deletedReplyIds = [...new Set([...(disk.deletedReplyIds ?? []), ...(incoming.deletedReplyIds ?? [])])].sort()
  const parents = new Set([...replyMap.values()].map((r) => r.parentId))
  for (const id of deletedReplyIds) {
    const reply = replyMap.get(id)
    if (reply && parents.has(id)) {
      replyMap.set(id, { ...reply, body: '', deleted: true })
    } else {
      replyMap.delete(id)
    }
  }
  const mergedReplies = Array.from(replyMap.values()).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )

  const historyMap = new Map<string, StatusHistoryEntry>()
  for (const e of disk.statusHistory) {
    historyMap.set(e.id, e)
  }
  for (const e of incoming.statusHistory) {
    historyMap.set(e.id, e)
  }
  const mergedHistory = Array.from(historyMap.values()).sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
  )

  const latestEvent = mergedHistory[mergedHistory.length - 1]
  const derivedStatus: ThreadStatus = latestEvent
    ? latestEvent.action === 'resolved'
      ? 'resolved'
      : 'open'
    : incoming.updatedAt >= disk.updatedAt
      ? incoming.status
      : disk.status

  const newer = (incoming.bodyUpdatedAt ?? incoming.createdAt) > (disk.bodyUpdatedAt ?? disk.createdAt)
    ? incoming : disk
  const timestamps = [
    disk.updatedAt,
    incoming.updatedAt,
    ...mergedReplies.map((r) => r.updatedAt ?? r.createdAt),
    ...mergedHistory.map((e) => e.at)
  ].sort()
  const maxUpdatedAt = timestamps[timestamps.length - 1] ?? newer.updatedAt

  return {
    schemaVersion: 1,
    id: disk.id,
    filePath: incoming.filePath || disk.filePath,
    status: derivedStatus,
    createdAt: disk.createdAt <= incoming.createdAt ? disk.createdAt : incoming.createdAt,
    updatedAt: maxUpdatedAt,
    author: disk.author,
    anchor: newer.anchor,
    body: newer.body,
    ...(newer.bodyUpdatedAt ? { bodyUpdatedAt: newer.bodyUpdatedAt } : {}),
    replies: mergedReplies,
    ...(deletedReplyIds.length ? { deletedReplyIds } : {}),
    statusHistory: mergedHistory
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

export function addReplyToThread(
  thread: ReviewThread,
  params: {
    parentId?: string | null
    author: ReviewAuthor
    body: string
    now?: Date
  }
): { thread: ReviewThread; reply: ReviewReply } {
  const body = params.body.trim()
  if (!body) {
    throw new Error('Reply body cannot be empty')
  }
  const now = params.now ?? new Date()
  const iso = monotonicIso(now, [thread.updatedAt, ...thread.replies.map((r) => r.createdAt)])
  const parentId = params.parentId ?? null
  if (parentId && !thread.replies.some((r) => r.id === parentId && !r.deleted)) {
    throw new Error('Parent reply no longer exists')
  }
  const reply: ReviewReply = {
    id: generateId('rep', now),
    parentId,
    author: normalizeAuthor(params.author),
    body,
    createdAt: iso
  }
  return {
    reply,
    thread: {
      ...thread,
      updatedAt: iso,
      replies: [...thread.replies, reply]
    }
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
    replies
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
  const hasChildren = thread.replies.some((r) => r.parentId === replyId)
  const iso = monotonicIso(now, [thread.updatedAt])
  const replies = hasChildren
    ? thread.replies.map((r) =>
        r.id === replyId
          ? {
              ...r,
              body: '',
              deleted: true,
              updatedAt: iso
            }
          : r
      )
    : thread.replies.filter((r) => r.id !== replyId)

  return {
    ...thread,
    updatedAt: iso,
    ...(!hasChildren ? { deletedReplyIds: [...new Set([...(thread.deletedReplyIds ?? []), replyId])].sort() } : {}),
    replies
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

export function transitionThreadStatus(
  thread: ReviewThread,
  nextStatus: ThreadStatus,
  by: ReviewAuthor,
  note?: string,
  now = new Date()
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
  if (data?.schemaVersion !== undefined && data.schemaVersion !== 1) {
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

export async function readAllThreadsFromDisk(
  workspaceRoot: string,
  storageDir = DEFAULT_STORAGE_DIR,
  issues: ThreadReadIssue[] = []
): Promise<ReviewThread[]> {
  const dir = getThreadsDirPath(workspaceRoot, storageDir)
  const relativeDir = sanitizeStorageDir(storageDir) + '/' + THREADS_SUBDIR
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (err) {
    if (!missing(err)) issues.push({ path: relativeDir, reason: 'unreadable' })
    return []
  }
  const threads: ReviewThread[] = []
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue
    try {
      threads.push(decodeThread(await readFile(join(dir, name), 'utf8'), name))
    } catch (err) {
      if (!missing(err)) {
        issues.push({
          path: relativeDir + '/' + name,
          reason: err instanceof InvalidThreadFile ? err.reason : 'unreadable'
        })
      }
    }
  }
  return sortThreadsForDisplay(threads)
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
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
  const raw = await readIfPresent(getThreadFilePath(workspaceRoot, threadId, storageDir))
  return raw === null ? null : decodeThread(raw, threadId + '.json')
}

async function changeThread<T extends ReviewThread | null>(
  root: string,
  id: string,
  storageDir: string,
  change: (current: ReviewThread | null) => T
): Promise<T> {
  const path = getThreadFilePath(root, id, storageDir)
  await mkdir(getThreadsDirPath(root, storageDir), { recursive: true })
  return withThreadLock(path, async () => {
    const raw = await readIfPresent(path)
    const current = raw === null ? null : decodeThread(raw, id + '.json')
    const next = change(current)
    if (next && next.id !== id) throw new Error('Cannot change review thread ID')

    // Git and external editors do not participate in our advisory lock.
    const verifyUnchanged = async () => {
      if ((await readIfPresent(path)) !== raw) {
        throw Object.assign(new Error('Review file changed on disk. Refresh and retry.'), { code: 'conflict' })
      }
    }
    if (!next) {
      if (current) {
        await verifyUnchanged()
        await rm(path)
      }
      return next
    }
    const content = serializeReviewThread(next)
    const tmp = path + '.' + randomBytes(8).toString('hex') + '.tmp'
    try {
      await writeFile(tmp, content, 'utf8')
      await verifyUnchanged()
      await rename(tmp, path)
    } finally {
      await rm(tmp, { force: true })
    }
    return next
  })
}

export async function writeThreadToDisk(
  root: string,
  thread: ReviewThread,
  storageDir = DEFAULT_STORAGE_DIR
): Promise<ReviewThread> {
  return changeThread(root, thread.id, storageDir, (disk) =>
    disk ? mergeReviewThreads(disk, thread) : thread
  )
}

export async function mutateThreadOnDisk(
  root: string,
  id: string,
  storageDir: string,
  update: (thread: ReviewThread) => ReviewThread
): Promise<ReviewThread> {
  return changeThread(root, id, storageDir, (current) => {
    if (!current) throw new Error(`Thread not found: ${id}`)
    return update(current)
  })
}

export async function deleteThreadFromDisk(
  root: string,
  id: string,
  storageDir = DEFAULT_STORAGE_DIR,
  beforeDelete?: (current: ReviewThread) => void
): Promise<void> {
  await changeThread(root, id, storageDir, (current) => {
    if (current) beforeDelete?.(current)
    return null
  })
}

export function normalizePathSeparators(input: string): string {
  return normalize(input).replace(/\\/g, '/')
}
