import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { createAnchorLocator } from './anchor'
import { enrichAnchor, loadDocument, validMarkdown, type DocumentHandle } from './document'
import { categoryLabels, t } from './i18n'
import { triage } from './inbox'
import { buildReplyTree, compareReplies, flattenReplyTree, replyExcerpt } from './thread-model'
import {
  createThreadRecord,
  insertThreadOnce,
  isValidThreadId,
  mutateThreadOnDisk,
  readAllThreadsFromDisk,
  readThreadFromDisk,
  sanitizeStorageDir,
  updateThreadBody
} from './store'
import type { NativeNote, NativeWorkspace } from './native-runtime'
import type {
  NativeEditedThread,
  NativeSkippedImport,
  ResolvedLanguage,
  ReviewAuthor,
  ReviewThread,
  TextAnchor,
  ThreadReadIssue
} from './types'

export interface NativeScope {
  workspaceId: string
  root: string
  dir: string
}

export type NativePreferences = {
  since: number
  dir: string
  displayed: string[]
  cleanupPending?: boolean
}

export interface SyncRequest extends NativeScope {
  host: NativeWorkspace
  preferences: NativePreferences
  showResolved: boolean
  language: ResolvedLanguage
  getAuthor(): Promise<{ author: ReviewAuthor; headCommit: string | null }>
  checkActive(): Promise<void>
  restore?: boolean
  disable?: boolean
}

function digest(...fields: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
}

export function nativeKey(scope: NativeScope): string {
  return 'rich-v1-' + digest(scope.workspaceId, scope.root)
}

function scopePrefix(hostId: string, dir: string): string {
  return 'grn:v1:' + digest(hostId, dir) + ':'
}

function signature(n: NativeNote): string {
  return digest(n.filePath, n.startLine, n.lineNumber, n.selectedText, n.body, n.createdAt)
}

function cardContent(thread: ReviewThread, lang: ResolvedLanguage, confidence: string) {
  const author = (name: string) => name.replace(/\s+/g, ' ').slice(0, 60)
  const status = thread.status === 'resolved' ? (lang === 'zh-CN' ? ' · 已解决' : ' · Resolved') : ''
  const warning = confidence === 'orphaned' ? ' · ' + t(lang, 'quoteMissing') :
    confidence === 'ambiguous' ? ' · ' + t(lang, 'ambiguous') :
    confidence === 'line-fallback' ? ' · ' + t(lang, 'lineOnly') : ''
  const { category, assignee } = triage(thread)
  const pending = thread.review?.suggestions?.filter(item => item.status === 'proposed').length ?? 0
  const tag = (category === 'general' ? '' : ' · ' + categoryLabels(lang)[category]) +
    (pending ? ' · ' + t(lang, 'pendingProposals', { count: pending }) : '')
  const owner = assignee ? ' → ' + author(assignee.name) : ''
  const header = '[Git' + status + tag + warning + ' · ' + author(thread.author.name) + owner + '] '
  const replies = thread.replies.filter((item) => !item.deleted).sort(compareReplies)
  const main = replies.length && thread.body.length > 800 ? thread.body.slice(0, 799) + '…' : thread.body
  const lines: string[] = []
  // Choose by recency, then display in tree order. Number the complete tree first so
  // a child and its parent have the same labels here and in the panel.
  const recent = new Set(replies.slice(-3).map((r) => r.id))
  const tree = flattenReplyTree(buildReplyTree(thread.replies))
  const nested = tree.some((item) => item.parent)
  const context = new Set<string>()
  for (const { reply, parent } of tree) {
    if (recent.has(reply.id) && parent && !recent.has(parent.reply.id)) context.add(parent.reply.id)
  }
  const hidden = replies.filter((r) => !recent.has(r.id) && !context.has(r.id)).length
  for (const { reply, depth, label } of tree) {
    if (!recent.has(reply.id) && !context.has(reply.id)) continue
    const indent = '　'.repeat(Math.min(depth, 3))
    const prefix = nested ? (depth ? indent + '↳ ' : '') + label + ' ' : '↳ '
    if (reply.deleted) {
      lines.push(prefix + t(lang, 'deletedReplyNotice'))
    } else {
      const body = context.has(reply.id) ? '「' + replyExcerpt(reply.body) + '」' : replyExcerpt(reply.body, 240)
      const separator = depth >= 2 ? '\n' + indent + '　' : '  '
      lines.push(prefix + author(reply.author.name) + separator + body)
    }
  }
  if (hidden) lines.push('… ' + t(lang, 'nativeHiddenReplies', { count: hidden }))
  const footer = lines.length ? '\n' + lines.join('\n') : ''
  const text = header + main + footer
  return {
    header, footer, truncated: main !== thread.body || text.length > 2400,
    body: text.length > 2400 ? text.slice(0, 2399) + '…' : text
  }
}

function projection(
  thread: ReviewThread,
  ctx: SyncRequest,
  locate: ReturnType<typeof createAnchorLocator>
) {
  const quote = thread.anchor.exact.trim()
  const match = locate(thread.anchor)
  const start = match.matched ? match.startLine : thread.anchor.startLine
  const end = match.matched ? match.endLine : thread.anchor.endLine
  const content = cardContent(thread, ctx.language, match.confidence)
  const note: NativeNote = {
    id: '',
    source: 'markdown',
    side: 'modified',
    worktreeId: ctx.host.id,
    filePath: thread.filePath,
    lineNumber: end,
    ...(start < end ? { startLine: start } : {}),
    ...(quote ? { selectedText: quote } : {}),
    createdAt: Date.parse(thread.createdAt) || 1,
    body: content.body
  }
  note.id = scopePrefix(ctx.host.id, ctx.dir) + thread.id + ':' + signature(note)
  return { note, header: content.header, footer: content.footer, truncated: content.truncated }
}

function markdownNotes(host: NativeWorkspace) {
  return host.notes.filter((n) => n.source === 'markdown' && n.worktreeId === host.id && n.side === 'modified')
}

export function importBody(n: NativeNote, since: number): string {
  if (
    n.id.startsWith('grn:') ||
    n.createdAt < since ||
    n.sentAt ||
    !Number.isSafeInteger(n.createdAt) ||
    n.createdAt > Date.now() + 60_000 ||
    n.lineNumber < 1
  ) {
    return ''
  }
  // Explicit lowercase /git followed by ASCII space, full-width space, or newline.
  const match = /^\/git(?:[ \u3000]|\r?\n)([\s\S]*)$/.exec(n.body)
  return match ? match[1].trim() : ''
}

function editVersion(note: NativeNote): string {
  return digest(note.id, signature(note), note.updatedAt)
}

// Only a complete projection with its generated boundaries intact is reversible.
// Validate the baseline again under the file lock before accepting a local edit.
function inspectEdit(thread: ReviewThread, ctx: SyncRequest, note: NativeNote,
  locate: ReturnType<typeof createAnchorLocator>
): { blocked: NonNullable<NativeEditedThread['blocked']> } | { body: string } {
  const { note: base, header, footer, truncated } = projection(thread, ctx, locate)
  if (base.id !== note.id || signature({ ...note, body: base.body }) !== signature(base)) {
    return { blocked: 'changed' }
  }
  if (truncated) return { blocked: 'truncated' }
  if (!note.body.startsWith(header) || !note.body.endsWith(footer)) return { blocked: 'summary' }
  const body = note.body.slice(header.length, note.body.length - footer.length).trim()
  if (!body || (footer && body.includes(footer) && !thread.body.includes(footer))) return { blocked: 'summary' }
  return { body }
}

export function nativeViewChanged(host: NativeWorkspace, prefs: NativePreferences, shown: number): boolean {
  const displayed = new Set(prefs.displayed)
  // A skipped /git note may disappear or its document may become readable
  // between polls. Retain only a marker so the last warning can be cleared.
  if (displayed.has('pending-import')) return true
  const pending = new Set(prefs.displayed.filter(key => key.startsWith('edit:')))
  let visible = 0
  for (const n of markdownNotes(host)) {
    if (importBody(n, prefs.since) && /\.(md|markdown)$/i.test(n.filePath)) return true
    if (pending.size && n.id.startsWith('grn:') && pending.delete('edit:' + editVersion(n))) continue
    if (displayed.has(n.id)) {
      if (!n.id.endsWith(':' + signature(n))) return true
      visible++
    }
  }
  return pending.size > 0 || visible !== shown
}

export async function synchronizeNotes(ctx: SyncRequest) {
  const { host, dir, preferences } = ctx
  const prefix = scopePrefix(host.id, preferences.dir)
  const owned: NativeNote[] = []
  const edited = new Set<string>()
  const editedThreads: NativeEditedThread[] = []
  const localEdits = new Map<string, NativeNote>()
  const skippedMap = new Map<string, NativeSkippedImport>()
  const inputs: NativeNote[] = []
  for (const note of markdownNotes(host)) {
    if (note.id.startsWith(prefix)) {
      const [id, stamp, extra] = note.id.slice(prefix.length).split(':')
      if (!isValidThreadId(id) || !stamp || extra !== undefined) continue
      if (stamp === signature(note)) owned.push(note)
      else {
        edited.add(id) // Keep a locally edited card private and intact.
        localEdits.set(id, note)
        editedThreads.push({ threadId: id, filePath: note.filePath, editVersion: editVersion(note) })
      }
    } else if (importBody(note, preferences.since)) {
      if (validMarkdown(note.filePath, dir)) {
        inputs.push(note)
      } else if (/\.(md|markdown)$/i.test(note.filePath)) {
        skippedMap.set(`invalidPath:${note.filePath}`, { filePath: note.filePath, reason: 'invalidPath' })
      }
    }
  }
  if (ctx.disable) {
    if (owned.length) {
      await ctx.checkActive()
      await host.apply([], owned)
    }
    return {
      displayed: [],
      imported: 0,
      edited: edited.size,
      editedThreads,
      skippedImports: [...skippedMap.values()],
      shown: 0
    }
  }
  if (preferences.dir !== dir || sanitizeStorageDir(dir) !== dir) throw new Error('Review folder changed')
  const root = await realpath(ctx.root)
  const issues: ThreadReadIssue[] = []
  const threads = await readAllThreadsFromDisk(root, dir, issues, 'raw')
  const folder = dir + '/threads'
  const damaged = new Set(issues.map((issue) => issue.path))
  if (damaged.has(folder)) throw new Error('Unreadable review folder')
  const byId = new Map(threads.map((item) => [item.id, item]))
  const converted: NativeNote[] = []
  const docs = new Map<string, DocumentHandle>()
  async function getDoc(file: string): Promise<DocumentHandle> {
    if (!docs.has(file)) {
      // Keep a bounded set of source documents alive even in a large review.
      if (docs.size >= 8) docs.delete(docs.keys().next().value!)
      docs.set(file, await loadDocument(root, file))
    }
    return docs.get(file)!
  }
  for (const n of inputs) {
    const doc = await getDoc(n.filePath)
    if (!doc.ok) {
      skippedMap.set(`${doc.reason}:${n.filePath}`, { filePath: n.filePath, reason: doc.reason })
      continue
    }
    const body = importBody(n, preferences.since)
    const id = 'thr_orca_' + digest(host.id, n.id)
    let thread = byId.get(id)
    if (!thread) {
      const { author, headCommit } = await ctx.getAuthor()
      const exact = n.selectedText?.trim() ?? ''
      const anchor: TextAnchor = {
        exact,
        startLine: n.startLine ?? n.lineNumber,
        endLine: n.lineNumber,
        ...(headCommit ? { baseCommit: headCommit } : {})
      }
      const record = createThreadRecord({
        filePath: n.filePath,
        body,
        author,
        now: new Date(n.createdAt),
        anchor: enrichAnchor(doc, anchor)
      })
      await ctx.checkActive()
      thread = await insertThreadOnce(root, { ...record, id }, dir, ctx.checkActive)
      byId.set(id, thread)
    }
    if (
      thread.body === body &&
      thread.filePath === n.filePath &&
      thread.anchor.exact.trim().replace(/\s+/g, ' ') === (n.selectedText?.trim() ?? '').replace(/\s+/g, ' ')
    ) {
      converted.push(n)
    } else {
      edited.add(id)
      if (!editedThreads.some((item) => item.threadId === id)) {
        editedThreads.push({ threadId: id, filePath: n.filePath })
      }
    }
  }

  for (const item of editedThreads) {
    const thread = byId.get(item.threadId)
    const note = localEdits.get(item.threadId)
    if (!thread || !note || !validMarkdown(thread.filePath, dir) || (!ctx.showResolved && thread.status === 'resolved')) {
      item.blocked = 'unavailable'
      continue
    }
    const doc = await getDoc(thread.filePath)
    if (!doc.ok) item.blocked = 'unavailable'
    else {
      const edit = inspectEdit(thread, ctx, note, doc.locate)
      if ('blocked' in edit) item.blocked = edit.blocked
    }
  }
  const desired = new Map<string, NativeNote>()
  for (const thread of byId.values()) {
    if (
      !validMarkdown(thread.filePath, dir) ||
      edited.has(thread.id) ||
      (!ctx.showResolved && thread.status === 'resolved')
    ) {
      continue
    }
    const doc = await getDoc(thread.filePath)
    if (doc.ok) {
      const { note: card } = projection(thread, ctx, doc.locate)
      desired.set(card.id, card)
    }
  }

  // Respect native "clear"/delete until the user refreshes or the thread changes.
  const displayed = [
    ...desired.keys(), ...Array.from(localEdits.values(), n => 'edit:' + editVersion(n)),
    ...(skippedMap.size || inputs.length > converted.length ? ['pending-import'] : [])
  ].sort()
  const previous = new Set(ctx.restore ? [] : preferences.displayed)
  const existing = new Set(host.notes.map((n) => n.id))
  const add = [...desired.values()].filter((n) => !existing.has(n.id) && !previous.has(n.id))
  const remove = owned.filter((n) => {
    const id = n.id.slice(prefix.length).split(':')[0]
    return !desired.has(n.id) && !damaged.has(folder + '/' + id + '.json')
  })
  if (add.length || remove.length || converted.length) {
    await ctx.checkActive()
    await host.apply(add, remove.concat(converted))
  }
  return {
    displayed,
    imported: converted.length,
    edited: edited.size,
    editedThreads,
    skippedImports: [...skippedMap.values()],
    shown: add.length + owned.filter((n) => desired.has(n.id)).length
  }
}

// Fetch only the user's selected, modified Git card. Ordinary personal notes
// and other worktrees are never returned, and a stale selection cannot be read.
export function selectedNativeEdit(
  ctx: Pick<SyncRequest, 'host' | 'preferences' | 'dir' | 'language'>,
  threadId: string,
  expectedEdit?: string
): NativeNote {
  const { host, dir, preferences } = ctx
  const prefix = scopePrefix(host.id, preferences.dir) + threadId + ':'
  const candidates = markdownNotes(host).filter(note => {
    if (!note.id.startsWith(prefix)) return false
    const stamp = note.id.slice(prefix.length)
    return /^[a-f0-9]{32}$/.test(stamp) && stamp !== signature(note) &&
      (expectedEdit === undefined || expectedEdit === editVersion(note))
  })
  if (!isValidThreadId(threadId) || candidates.length !== 1 || preferences.cleanupPending ||
      dir !== preferences.dir || sanitizeStorageDir(dir) !== dir) {
    throw Object.assign(new Error(t(ctx.language, 'nativeEditChanged')), { code: 'conflict' })
  }
  return candidates[0]
}

export async function resolveNativeEditedCard(
  ctx: SyncRequest & { threadId: string; action: 'push' | 'restore'; expectedEdit?: string }
): Promise<{ updatedGit: boolean }> {
  const { host, dir, threadId, action } = ctx
  const editedNote = selectedNativeEdit(ctx, threadId, ctx.expectedEdit)
  const stale = () => Object.assign(new Error(t(ctx.language, 'nativeEditChanged')), { code: 'conflict' })
  const root = await realpath(ctx.root)
  const baseline = await readThreadFromDisk(root, threadId, dir)
  if (!baseline || !validMarkdown(baseline.filePath, dir) || (!ctx.showResolved && baseline.status === 'resolved')) {
    throw new Error(t(ctx.language, 'nativeSourceMissing'))
  }
  const doc = await loadDocument(root, baseline.filePath)
  if (!doc.ok) throw new Error(t(ctx.language, 'nativeSourceMissing'))
  await ctx.checkActive()
  const thread = await mutateThreadOnDisk(root, threadId, dir, current => {
    if (current.filePath !== baseline.filePath || (!ctx.showResolved && current.status === 'resolved')) throw stale()
    if (action === 'restore') return current
    const edit = inspectEdit(current, ctx, editedNote, doc.locate)
    if ('blocked' in edit) {
      if (edit.blocked === 'changed') throw stale()
      throw new Error(t(ctx.language, 'nativeSummaryReadOnly'))
    }
    return updateThreadBody(current, edit.body)
  }, ctx.checkActive)
  const { note: card } = projection(thread, ctx, doc.locate)
  await ctx.checkActive()
  await host.apply([card], [editedNote])
  return { updatedGit: action === 'push' }
}
