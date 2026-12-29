import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { enrichAnchor, loadDocument, validMarkdown, type DocumentHandle } from './document'
import { createThreadRecord, insertThreadOnce, sanitizeStorageDir } from './store'
import type { NativeNote, NativeWorkspace } from './native-runtime'
import type { NativeSkippedImport, ReviewAuthor, TextAnchor } from './types'

export interface NativeScope {
  workspaceId: string
  root: string
  dir: string
}

export type NativePreferences = {
  since: number
  dir: string
  importedIds: string[]
}

export interface ImportContext extends NativeScope {
  getAuthor(): Promise<{ author: ReviewAuthor; headCommit: string | null }>
  checkActive(): Promise<void>
}

function digest(...fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
}

// A previous two-way sync preference never authorizes this new CLI-based import.
export function nativeKey(scope: NativeScope): string {
  return 'native-import-v1-' + digest(scope.workspaceId, scope.root)
}

function importBody(n: NativeNote, since: number): string {
  if (n.id.startsWith('grn:') || n.sentAt != null || !Number.isSafeInteger(n.createdAt) ||
      n.createdAt < since || n.createdAt > Date.now() || n.lineNumber < 1) return ''
  // Explicit lowercase /git followed by ASCII space, full-width space, or newline.
  return /^\/git(?:[ \u3000]|\r?\n)([\s\S]*)$/.exec(n.body)?.[1].trim() ?? ''
}

export async function importNativeNotes(ctx: ImportContext, host: NativeWorkspace, prefs: NativePreferences) {
  const { dir } = ctx
  if (prefs.dir !== dir || sanitizeStorageDir(dir) !== dir) throw new Error('Review folder changed')
  // Native originals remain in Orca. Remember handled IDs even after their
  // discussions are deleted or moved, without retaining the source text.
  const handled = new Set(prefs.importedIds)
  const skipped = new Map<string, NativeSkippedImport>()
  const docs = new Map<string, DocumentHandle>()
  let root: string | undefined
  for (const n of host.notes) {
    if (n.source !== 'markdown' || n.side !== 'modified' || n.worktreeId !== host.id) continue
    const body = importBody(n, prefs.since)
    if (!body || !/\.(md|markdown)$/i.test(n.filePath)) continue
    const id = 'thr_orca_' + digest(host.id, n.id)
    if (handled.has(id)) continue
    const filePath = n.filePath
    if (!validMarkdown(filePath, dir)) {
      skipped.set(filePath, { filePath, reason: 'invalidPath' })
      continue
    }
    root ??= await realpath(ctx.root)
    let doc = docs.get(filePath)
    if (!doc) {
      if (docs.size >= 8) docs.delete(docs.keys().next().value!)
      doc = await loadDocument(root, filePath)
      docs.set(filePath, doc)
    }
    if (!doc.ok) {
      skipped.set(filePath, { filePath, reason: doc.reason })
      continue
    }
    await ctx.checkActive()
    const { author, headCommit } = await ctx.getAuthor()
    const anchor: TextAnchor = {
      exact: n.selectedText?.trim() ?? '',
      startLine: n.startLine ?? n.lineNumber,
      endLine: n.lineNumber,
      ...(headCommit ? { baseCommit: headCommit } : {})
    }
    const record = createThreadRecord({
      filePath, body, author, now: new Date(n.createdAt), anchor: enrichAnchor(doc, anchor)
    })
    try {
      // The deterministic ID also protects retries after a crash or a race
      // between workers. An existing thread always wins, including local edits.
      await insertThreadOnce(root, { ...record, id }, dir, ctx.checkActive)
      handled.add(id)
    } catch {
      await ctx.checkActive()
      skipped.set(filePath, { filePath, reason: 'cannotSave' })
    }
  }
  return { importedIds: [...handled], skippedImports: [...skipped.values()] }
}
