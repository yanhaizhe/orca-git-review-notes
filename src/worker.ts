import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { compareRevisions, documentDiff, recentRevisions } from './incremental'
import { gitDiff, readGitThreadStatus, runGit } from './git'
import { migrate, previewLocation, previewMigration, reanchor } from './locations'
import type { OrcaWorkerApi } from 'orca/worker'
import { createAIReview, type AIContext } from './ai'
import { enrichAnchor, loadDocument, MAX_MD_BYTES, validMarkdown } from './document'
import { categoryLabels, locationLabels, proposalLabels, normalizeLanguageSetting, resolveLanguage, t } from './i18n'
import { createNativeBridge } from './native-bridge'
import { decideChange, proposeChange, sourceFor, type ReviewTarget } from './suggestions'
import { createThreadWatcher } from './thread-watcher'
import './protocol'
import type {
  AddReplyInput,
  CreateThreadInput,
  DeleteReplyInput,
  DeleteThreadInput,
  ExportSummaryInput,
  GetSnapshotInput,
  NotesChangedEvent,
  OpenDocumentInput,
  ResolveConflictInput,
  ResolveNativeEditInput,
  SetStatusInput,
  UpdateReplyInput,
  UpdateThreadInput,
  WorkspaceTarget
} from './protocol'
import {
  addReplyToThread,
  createThreadRecord,
  DEFAULT_STORAGE_DIR,
  deleteReplyInThread,
  deleteThreadFromDisk,
  editReplyInThread,
  filterThreads,
  isValidThreadId,
  mutateThreadOnDisk,
  normalizeAuthor,
  normalizeRepoRelativePath,
  previewConflictFileOnDisk,
  readAllThreadsFromDisk,
  resolveConflictFileOnDisk,
  sanitizeStorageDir,
  setTriage,
  THREADS_SUBDIR,
  transitionThreadStatus,
  updateThreadBody,
  writeThreadToDisk
} from './store'
import { formatThreadsMarkdownSummary, replyExcerpt } from './thread-model'
import type {
  LanguageSetting,
  ResolvedLanguage,
  ReviewAuthor,
  ReviewThread,
  ThreadReadIssue,
  WorkspaceMarkdownFile,
  WorkspaceSnapshot
} from './types'

const MAX_SCAN_DEPTH = 64
const MAX_SCANNED_MDS = 300
const GIT_INFO_TTL_MS = 10_000
const SKIP_DIRS = new Set([
  '.git',
  '.orca',
  '.orca-reviews',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  'venv'
])

interface ActiveWorkspace {
  kind?: 'worktree' | 'folder'
  workspaceId: string | null
  workspaceName: string
  workspacePath: string | null
  branch: string | null
}

interface GitInfoCache {
  workspacePath: string
  fetchedAt: number
  userName: string
  userEmail: string
  headCommit: string | null
}

interface PluginSettingsSnapshot {
  languageSetting: LanguageSetting
  storageDir: string
  authorName: string
  authorEmail: string
  allowAgentLaunch: boolean
  omitAuthorEmail: boolean
  showResolvedInEditor: boolean
}

const stopWatchers = new Set<() => void>()

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isLocalHost(hostId: string | null | undefined, wsPath: string): boolean {
  if (hostId !== null && hostId !== undefined && hostId !== 'local') {
    return false
  }
  const lower = wsPath.toLowerCase()
  if (lower.startsWith('ssh:') || lower.startsWith('runtime:')) {
    return false
  }
  return Boolean(wsPath.trim())
}

export default function activate(orca: OrcaWorkerApi): void {
  const ai = createAIReview()
  stopWatchers.add(ai.reset)
  let revision = 0
  const watcher = createThreadWatcher(() => {
    void refreshStatusBarAndNotify({ reason: 'external' })
  })
  stopWatchers.add(watcher.close)
  let hostLocale: string | null = null
  let gitInfoCache: GitInfoCache | null = null
  let writeQueue: Promise<unknown> = Promise.resolve()
  const native = createNativeBridge({
    storage: orca.storage,
    current: nativeContext,
    serialize,
    onChange(imported) {
      if (imported) void refreshStatusBarAndNotify({ reason: 'external' })
      else notifyPanels({ reason: 'external' })
    }
  })
  stopWatchers.add(native.close)

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = writeQueue.then(task, task)
    writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  function makeHostError(code: string, message: string): Error & { code: string } {
    const err = new Error(message) as Error & { code: string }
    err.code = code
    return err
  }

  async function readSettings(required = false): Promise<PluginSettingsSnapshot> {
    try {
      const all = await orca.settings.get()
      return {
        languageSetting: normalizeLanguageSetting(all.language),
        storageDir: sanitizeStorageDir(all.storageDir ?? DEFAULT_STORAGE_DIR),
        authorName: typeof all.authorName === 'string' ? all.authorName.trim() : '',
        authorEmail: typeof all.authorEmail === 'string' ? all.authorEmail.trim() : '',
        allowAgentLaunch: all.allowAgentLaunch === true,
        omitAuthorEmail: all.omitAuthorEmail === true,
        showResolvedInEditor: all.showResolvedInEditor !== false
      }
    } catch (err) {
      if (required) throw err
      return {
        languageSetting: 'auto',
        storageDir: DEFAULT_STORAGE_DIR,
        authorName: '',
        authorEmail: '',
        allowAgentLaunch: false,
        omitAuthorEmail: false,
        showResolvedInEditor: true
      }
    }
  }

  async function resolveCurrentLanguage(
    settings?: PluginSettingsSnapshot,
    localeHint?: string
  ): Promise<{ language: ResolvedLanguage; languageSetting: LanguageSetting }> {
    if (localeHint) {
      hostLocale = localeHint
    }
    const cfg = settings ?? (await readSettings())
    return {
      language: resolveLanguage(cfg.languageSetting, hostLocale),
      languageSetting: cfg.languageSetting
    }
  }

  async function resolveActiveWorkspace(): Promise<ActiveWorkspace> {
    let ctx: { workspaceId?: string; branch: string; displayName: string } | null = null
    try {
      ctx = await orca.host.call('workspace.readContext')
    } catch {
      ctx = null
    }

    let workspaces: {
      id: string
      kind?: 'worktree' | 'folder'
      name: string
      path: string
      branch: string | null
      hostId: string | null
    }[] = []
    try {
      const list = await orca.host.call('workspace.list')
      workspaces = list.workspaces
    } catch {
      workspaces = []
    }

    // A remote, absent or truncated workspace must never select an unrelated local repository.
    const match = ctx?.workspaceId && workspaces.find((w) => w.id === ctx.workspaceId)
    if (ctx && match && isLocalHost(match.hostId, match.path)) {
      return {
        kind: match.kind,
        workspaceId: match.id,
        workspaceName: ctx.displayName || match.name,
        workspacePath: match.path,
        branch: ctx.branch || match.branch || null
      }
    }

    return {
      workspaceId: ctx?.workspaceId ?? null,
      workspaceName: ctx?.displayName ?? '',
      workspacePath: null,
      branch: ctx?.branch ?? null
    }
  }

  function activeGuard(ws: ActiveWorkspace, cfg: PluginSettingsSnapshot, version: number) {
    return async () => {
      const [active, settings] = await Promise.all([orca.host.call('workspace.readContext'), readSettings(true)])
      if (version !== revision || active?.workspaceId !== ws.workspaceId ||
          (active?.branch && ws.branch !== active.branch) || settings.storageDir !== cfg.storageDir) {
        throw makeHostError('conflict', t(resolveLanguage(cfg.languageSetting, hostLocale), 'workspaceChanged'))
      }
    }
  }

  async function nativeContext() {
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings(true)])
    if (version !== revision || ws.kind !== 'worktree' || !ws.workspaceId || !ws.workspacePath) return null
    const { workspaceId, workspacePath: root } = ws
    const { language } = await resolveCurrentLanguage(cfg)
    return {
      workspaceId,
      root,
      dir: cfg.storageDir,
      branch: ws.branch,
      language,
      showResolved: cfg.showResolvedInEditor,
      getAuthor: () => readGitInfo(root, cfg),
      checkActive: activeGuard(ws, cfg, version)
    }
  }

  async function readGitInfo(workspacePath: string | null, cfg: PluginSettingsSnapshot): Promise<{
    author: ReviewAuthor
    headCommit: string | null
  }> {
    let userName = ''
    let userEmail = ''
    let headCommit: string | null = null

    if (workspacePath) {
      const now = Date.now()
      if (
        gitInfoCache &&
        gitInfoCache.workspacePath === workspacePath &&
        now - gitInfoCache.fetchedAt < GIT_INFO_TTL_MS
      ) {
        userName = gitInfoCache.userName
        userEmail = gitInfoCache.userEmail
        headCommit = gitInfoCache.headCommit
      } else {
        const [gitName, gitEmail, gitHead] = await Promise.all([
          runGit(workspacePath, ['config', 'user.name']),
          runGit(workspacePath, ['config', 'user.email']),
          runGit(workspacePath, ['rev-parse', '--short', 'HEAD'])
        ])
        userName = gitName ?? ''
        userEmail = gitEmail ?? ''
        headCommit = gitHead
        gitInfoCache = {
          workspacePath,
          fetchedAt: now,
          userName,
          userEmail,
          headCommit
        }
      }
    }

    const fallbackUser = process.env.USER || process.env.USERNAME || 'Anonymous'
    const author = normalizeAuthor({
      name: cfg.authorName || userName || fallbackUser,
      email: cfg.omitAuthorEmail ? undefined : cfg.authorEmail || userEmail || undefined
    })

    return { author, headCommit }
  }

  async function scanMarkdownFiles(
    workspacePath: string,
    storageDir: string,
    threads: readonly ReviewThread[],
    query = ''
  ): Promise<{ files: WorkspaceMarkdownFile[]; truncated: boolean }> {
    const countsByFile = new Map<string, { open: number; resolved: number }>()
    for (const thread of threads) {
      const bucket = countsByFile.get(thread.filePath) ?? { open: 0, resolved: 0 }
      if (thread.status === 'resolved') {
        bucket.resolved++
      } else {
        bucket.open++
      }
      countsByFile.set(thread.filePath, bucket)
    }

    const results: WorkspaceMarkdownFile[] = []
    let truncated = false
    const rootAbs = resolve(workspacePath)
    const storagePath = resolve(rootAbs, storageDir)

    const walk = async (dirAbs: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH) return
      let entries
      try {
        entries = await readdir(dirAbs, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const name = entry.name
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(name) || join(dirAbs, name) === storagePath || name.startsWith('.')) {
            continue
          }
          await walk(join(dirAbs, name), depth + 1)
          if (truncated) return
          continue
        }
        if (!entry.isFile()) continue
        const ext = extname(name).toLowerCase()
        if (ext !== '.md' && ext !== '.markdown') continue
        const absPath = join(dirAbs, name)
        const relPath = relative(rootAbs, absPath).replace(/\\/g, '/')
        if (!validMarkdown(relPath, storageDir) || (query && !relPath.toLowerCase().includes(query))) continue
        if (results.length >= MAX_SCANNED_MDS) {
          truncated = true
          return
        }

        try {
          const info = await stat(absPath)
          if (info.size > MAX_MD_BYTES) continue
          const counts = countsByFile.get(relPath) ?? { open: 0, resolved: 0 }
          results.push({
            relativePath: relPath,
            fileName: basename(relPath),
            size: info.size,
            mtimeMs: info.mtimeMs,
            openCount: counts.open,
            resolvedCount: counts.resolved
          })
        } catch {
          // Skip unreadable files
        }
      }
    }

    await walk(rootAbs, 0)
    results.sort((a, b) => {
      if (b.openCount !== a.openCount) return b.openCount - a.openCount
      return a.relativePath.localeCompare(b.relativePath)
    })
    return { files: results, truncated }
  }

  async function findMissingThreadFiles(
    workspacePath: string,
    threads: readonly ReviewThread[],
    scannedFiles: readonly WorkspaceMarkdownFile[]
  ): Promise<string[]> {
    const known = new Set(scannedFiles.map((f) => f.relativePath))
    const uniquePaths = [...new Set(threads.map((item) => item.filePath))].sort()
    const missing: string[] = []
    for (const rel of uniquePaths) {
      if (known.has(rel)) continue
      try {
        const info = await stat(join(workspacePath, rel))
        if (!info.isFile()) missing.push(rel)
      } catch {
        missing.push(rel)
      }
    }
    return missing
  }

  async function updateStatusBar(threads: readonly ReviewThread[], lang: ResolvedLanguage): Promise<void> {
    const openCount = threads.filter((item) => item.status === 'open').length
    const totalCount = threads.length
    try {
      await orca.host.call('statusBar.update', {
        id: 'review-notes-count',
        text: t(lang, 'statusBarText', { open: openCount }),
        tooltip: t(lang, 'statusBarTooltip', { open: openCount, total: totalCount }),
        tone: openCount > 0 ? 'accent' : 'neutral',
        visible: true
      })
    } catch {
      // Status bar may not be available in headless/test hosts
    }
  }

  function notifyPanels(event: NotesChangedEvent): void {
    try {
      orca.panels.post('notes.changed', event)
    } catch {
      // Ignore post errors if no panels are open
    }
  }

  async function refreshStatusBarAndNotify(event: NotesChangedEvent): Promise<void> {
    native.schedule()
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings()])
    if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
    const { language } = await resolveCurrentLanguage(cfg)
    const threads = ws.workspacePath
      ? await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir, [], 'raw')
      : []
    if (version !== revision) return
    await updateStatusBar(threads, language)
    notifyPanels(event)
  }

  async function buildSnapshot(input?: GetSnapshotInput): Promise<WorkspaceSnapshot> {
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings()])
    if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
    if (input?.rescan) {
      gitInfoCache = null
      await native.refresh()
    }
    const { language, languageSetting } = await resolveCurrentLanguage(cfg, input?.locale)
    const { author: currentAuthor, headCommit } = await readGitInfo(ws.workspacePath, cfg)

    if (!ws.workspacePath) {
      if (version === revision) await updateStatusBar([], language)
      return {
        workspaceId: ws.workspaceId,
        workspaceName: ws.workspaceName,
        workspacePath: null,
        branch: ws.branch,
        storageDir: cfg.storageDir,
        currentAuthor,
        headCommit,
        language,
        languageSetting,
        showResolvedInEditor: cfg.showResolvedInEditor,
        issues: [],
        threads: [],
        markdownFiles: [],
        authors: [],
        counts: { total: 0, open: 0, resolved: 0, replies: 0 }
      }
    }

    const issues: ThreadReadIssue[] = []
    const threads = await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir, issues)
    const [{ files: markdownFiles, truncated: scanTruncated }, gitStatus] = await Promise.all([
      scanMarkdownFiles(ws.workspacePath, cfg.storageDir, threads),
      readGitThreadStatus(ws.workspacePath, cfg.storageDir)
    ])
    const missingFiles = await findMissingThreadFiles(ws.workspacePath, threads, markdownFiles)
    const nativeReview =
      ws.kind === 'worktree' && ws.workspaceId && ['darwin', 'linux'].includes(process.platform)
        ? await native
            .status({ workspaceId: ws.workspaceId, root: ws.workspacePath, dir: cfg.storageDir })
            .catch(() => ({ enabled: false, shown: 0, edited: 0, unavailable: true }))
        : undefined

    const authorSet = new Set<string>()
    let open = 0
    let resolved = 0
    let replies = 0
    for (const thread of threads) {
      if (thread.status === 'resolved') resolved++
      else open++
      authorSet.add(thread.author.name)
      for (const reply of thread.replies) {
        if (!reply.deleted) {
          replies++
          authorSet.add(reply.author.name)
        }
      }
    }

    if (version === revision) await updateStatusBar(threads, language)

    return {
      ...(nativeReview ? { nativeReview } : {}),
      issues,
      ...(gitStatus ? { gitChanges: gitStatus.changes, gitStatusByThread: gitStatus.byId } : {}),
      ...(!gitStatus && ws.kind === 'worktree' ? { gitStatusUnavailable: true } : {}),
      ...(missingFiles.length ? { missingFiles } : {}),
      ...(scanTruncated ? { scanTruncated: true } : {}),
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      workspacePath: ws.workspacePath,
      branch: ws.branch,
      storageDir: cfg.storageDir,
      currentAuthor,
      headCommit,
      language,
      languageSetting,
      showResolvedInEditor: cfg.showResolvedInEditor,
      threads,
      markdownFiles,
      authors: Array.from(authorSet).sort((a, b) => a.localeCompare(b)),
      counts: {
        total: threads.length,
        open,
        resolved,
        replies
      }
    }
  }

  async function requireWorkspace(input: WorkspaceTarget): Promise<{
    ws: ActiveWorkspace & { workspacePath: string; workspaceId: string }
    cfg: PluginSettingsSnapshot
    author: ReviewAuthor
    headCommit: string | null
    checkActive: () => Promise<void>
  }> {
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings(true)])
    if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
    if (!ws.workspacePath) {
      throw makeHostError('unavailable', t((await resolveCurrentLanguage(cfg)).language, 'noWorkspaceTitle'))
    }
    if (
      !ws.workspaceId ||
      ws.workspaceId !== input?.workspaceId ||
      (input.storageDir !== undefined && cfg.storageDir !== input.storageDir) ||
      (input.branch !== undefined && ws.branch !== input.branch) ||
      version !== revision
    ) {
      throw makeHostError('conflict', t((await resolveCurrentLanguage(cfg)).language, 'workspaceChanged'))
    }
    const { author, headCommit } = await readGitInfo(ws.workspacePath, cfg)
    return {
      ws: { ...ws, workspaceId: ws.workspaceId, workspacePath: ws.workspacePath },
      checkActive: activeGuard(ws, cfg, version),
      cfg,
      author,
      headCommit
    }
  }

  // --- RPC handlers ---

  orca.panels.handle('notes.getSnapshot', (input?: GetSnapshotInput) => buildSnapshot(input))

  async function nativeTarget(input: WorkspaceTarget, surface: string) {
    const ctx = await nativeContext()
    if (!ctx || ctx.workspaceId !== input?.workspaceId || ctx.dir !== input?.storageDir ||
        (input.branch !== undefined && ctx.branch !== input.branch) || surface !== 'panel') {
      throw makeHostError('conflict', t(ctx?.language ?? 'zh-CN', 'workspaceChanged'))
    }
    return ctx
  }

  orca.panels.handle('notes.setNativeReview', async (input: WorkspaceTarget & { enabled: boolean }, caller) => {
    const ctx = await nativeTarget(input, caller.panel.surface)
    if (typeof input.enabled !== 'boolean') throw makeHostError('invalid_params', 'Invalid toggle')
    return native.set(ctx, input.enabled)
  })

  orca.panels.handle('notes.readNativeEdit', async (input, caller) => {
    const ctx = await nativeTarget(input, caller.panel.surface)
    if (!isValidThreadId(input.threadId) || !input.expectedEdit) {
      throw makeHostError('invalid_params', t(ctx.language, 'nativeEditChanged'))
    }
    return native.readEdit(ctx, input.threadId, input.expectedEdit)
  })

  orca.panels.handle('notes.resolveNativeEdit', async (input: ResolveNativeEditInput, caller) => {
    const ctx = await nativeTarget(input, caller.panel.surface)
    if ((input.action !== 'push' && input.action !== 'restore') || !isValidThreadId(input.threadId)) {
      throw makeHostError('invalid_params', t(ctx.language, 'nativeEditChanged'))
    }
    return native.resolveEdit(ctx, input.threadId, input.action, input.expectedEdit)
  })

  orca.panels.handle('notes.createThread', (input: CreateThreadInput) => {
    return serialize(async () => {
      const { ws, cfg, author, headCommit, checkActive } = await requireWorkspace(input)
      let filePath: string
      try {
        filePath = normalizeRepoRelativePath(input.filePath)
      } catch (err) {
        throw makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
      }
      const doc = validMarkdown(filePath, cfg.storageDir)
        ? await loadDocument(await realpath(ws.workspacePath), filePath) : null
      if (!doc?.ok) {
        throw makeHostError('invalid_params', t((await resolveCurrentLanguage(cfg)).language, 'unavailableDocument'))
      }
      const enrichedAnchor = enrichAnchor(doc, {
        ...input.anchor,
        baseCommit: input.anchor.baseCommit ?? headCommit ?? undefined
      })
      let record: ReviewThread
      try {
        record = createThreadRecord({
          filePath,
          author,
          anchor: enrichedAnchor,
          body: input.body
        })
      } catch (err) {
        throw makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
      }

      const saved = await writeThreadToDisk(ws.workspacePath, record, cfg.storageDir, checkActive)
      await refreshStatusBarAndNotify({ reason: 'created', filePath: saved.filePath, threadId: saved.id })
      return { thread: saved }
    })
  })

  // Re-read and mutate under the per-thread lock, including physical leaf deletions.
  function updateThread(
    input: WorkspaceTarget & { threadId: string; expectedUpdatedAt?: string; expectedBody?: string; replyId?: string },
    reason: 'updated' | 'status' | 'replied',
    update: (thread: ReviewThread, author: ReviewAuthor) => ReviewThread
  ) {
    return serialize(async () => {
      const { ws, cfg, author, checkActive } = await requireWorkspace(input)
      const thread = await mutateThreadOnDisk(ws.workspacePath, input.threadId, cfg.storageDir, (current) => {
        checkDeleteVersion(current, input.expectedUpdatedAt, cfg.languageSetting)
        if (input.expectedBody !== undefined) {
          const latest = input.replyId
            ? current.replies.find(r => r.id === input.replyId && !r.deleted)?.body
            : current.body
          if (latest !== input.expectedBody) {
            throw makeHostError('conflict', t(resolveLanguage(cfg.languageSetting, hostLocale), 'editChanged'))
          }
        }
        try {
          return update(current, author)
        } catch (err) {
          throw makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
        }
      }, checkActive)
      const event = { reason, filePath: thread.filePath, threadId: thread.id }
      if (reason === 'status') await refreshStatusBarAndNotify(event)
      else {
        native.schedule()
        notifyPanels(event)
      }
      return { thread }
    })
  }

  orca.panels.handle('notes.updateThread', (input: UpdateThreadInput) =>
    updateThread(input, 'updated', (thread) => updateThreadBody(thread, input.body))
  )

  orca.panels.handle('notes.setTriage', input => {
    if (!input.expectedUpdatedAt) throw makeHostError('invalid_params', 'Review version required')
    return updateThread(input, 'updated', (thread, author) => setTriage(thread, input.assignee, input.category, author))
  })

  orca.panels.handle('notes.setStatus', (input: SetStatusInput) =>
    updateThread(input, 'status', (thread, author) => {
      if (input.status !== 'open' && input.status !== 'resolved') throw new Error('Invalid thread status')
      // A 0.3.0 panel followed addReply immediately with this exact auto-excerpt.
      const last = thread.replies.at(-1)
      const linked = input.status === 'resolved' && last && !last.deleted && last.createdAt === thread.updatedAt &&
        last.author.name === author.name && last.author.email === author.email &&
        input.note === replyExcerpt(last.body, 80) ? last.id : undefined
      return transitionThreadStatus(thread, input.status, author, input.note, new Date(), linked)
    })
  )

  function checkDeleteVersion(thread: ReviewThread, expected: string | undefined, language: LanguageSetting): void {
    if (expected !== undefined && expected !== thread.updatedAt) {
      throw makeHostError('conflict', t(resolveLanguage(language, hostLocale), 'confirmChanged'))
    }
  }

  orca.panels.handle('notes.deleteThread', (input: DeleteThreadInput) =>
    serialize(async () => {
      const { ws, cfg, checkActive } = await requireWorkspace(input)
      await deleteThreadFromDisk(ws.workspacePath, input.threadId, cfg.storageDir, (thread) =>
        checkDeleteVersion(thread, input.expectedUpdatedAt, cfg.languageSetting), checkActive
      )
      await refreshStatusBarAndNotify({ reason: 'deleted', threadId: input.threadId })
      return { deleted: true as const, threadId: input.threadId }
    })
  )

  orca.panels.handle('notes.addReply', async (input: AddReplyInput) => {
    let replyId = ''
    if ((input.requestId !== undefined && !isValidThreadId(input.requestId)) ||
        (input.resolve !== undefined && typeof input.resolve !== 'boolean')) {
      throw makeHostError('invalid_params', 'Invalid reply request ID')
    }
    const result = await updateThread(input, input.resolve ? 'status' : 'replied', (thread, author) => {
      const added = addReplyToThread(thread, {
        parentId: input.parentId, author, body: input.body, resolve: input.resolve === true,
        replyId: input.requestId ? 'rep_' + sha256Text(thread.id + ':' + input.requestId).slice(0, 32) : undefined
      })
      replyId = added.reply.id
      return added.thread
    })
    return { ...result, replyId }
  })

  orca.panels.handle('notes.updateReply', (input: UpdateReplyInput) =>
    updateThread(input, 'updated', (thread) => editReplyInThread(thread, input.replyId, input.body))
  )

  orca.panels.handle('notes.deleteReply', (input: DeleteReplyInput) =>
    updateThread(input, 'updated', (thread) => deleteReplyInThread(thread, input.replyId))
  )

  async function conflictTarget(input: ResolveConflictInput) {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const prefix = `${sanitizeStorageDir(cfg.storageDir)}/${THREADS_SUBDIR}/`
    if (typeof input.path !== 'string' || !input.path.startsWith(prefix) || !input.path.endsWith('.json')) {
      throw makeHostError('invalid_params', 'Invalid conflicted thread file path')
    }
    const threadId = input.path.slice(prefix.length, -5)
    if (!isValidThreadId(threadId)) throw makeHostError('invalid_params', 'Invalid thread ID')
    return { root: ws.workspacePath, threadId, cfg, checkActive }
  }

  function mergeError(err: unknown, cfg: PluginSettingsSnapshot) {
    const lang = resolveLanguage(cfg.languageSetting, hostLocale)
    const code = (err as { code?: string })?.code
    if (code === 'manual_merge') return makeHostError('conflict', t(lang, 'manualMerge'))
    if (code === 'conflict') return makeHostError('conflict', t(lang, 'mergeChanged'))
    return makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
  }

  orca.panels.handle('notes.previewConflict', async (input: ResolveConflictInput) => {
    const { root, threadId, cfg } = await conflictTarget(input)
    try {
      return await previewConflictFileOnDisk(root, threadId, cfg.storageDir)
    } catch (err) {
      throw mergeError(err, cfg)
    }
  })

  orca.panels.handle('notes.resolveConflict', (input: ResolveConflictInput) =>
    serialize(async () => {
      const { root, threadId, cfg, checkActive } = await conflictTarget(input)
      let thread: ReviewThread
      try {
        thread = await resolveConflictFileOnDisk(root, threadId, cfg.storageDir, input.expectedVersion, checkActive)
      } catch (err) {
        throw mergeError(err, cfg)
      }
      await refreshStatusBarAndNotify({ reason: 'updated', filePath: thread.filePath, threadId: thread.id })
      return { thread }
    })
  )

  async function aiContext(
    input: WorkspaceTarget,
    panel: { surface: string; contributionId: string; id: string }
  ): Promise<AIContext> {
    if (panel.surface !== 'panel' || panel.contributionId !== 'review-notes-panel' ||
        input.branch === undefined || !input.storageDir) {
      throw makeHostError('not_permitted', 'Use the review panel in the active workspace.')
    }
    const { ws, cfg, author, checkActive } = await requireWorkspace(input)
    const { language } = await resolveCurrentLanguage(cfg)
    return {
      root: ws.workspacePath, dir: cfg.storageDir, workspaceId: ws.workspaceId, branch: ws.branch,
      panelId: panel.id, language, author, checkActive,
      canLaunch: cfg.allowAgentLaunch && orca.host.has('agent.launch')
    }
  }

  orca.panels.handle('notes.previewAI', async (input, caller) =>
    ai.preview(await aiContext(input, caller.panel), input))

  orca.panels.handle('notes.launchAI', (input, caller) => serialize(async () => {
    const context = await aiContext(input, caller.panel)
    return ai.launch(context, input.token, input.confirmed, async (agent, prompt) => {
      if (!(await readSettings(true)).allowAgentLaunch) throw makeHostError('not_permitted', 'Agent launch is disabled.')
      await context.checkActive()
      return orca.host.call('agent.launch', { workspaceId: context.workspaceId, agent, prompt })
    })
  }))

  orca.panels.handle('notes.applyAI', (input, caller) => serialize(async () => {
    const context = await aiContext(input, caller.panel)
    const thread = await ai.apply(context, input.token, input.confirmed, input.result)
    native.schedule()
    notifyPanels({ reason: 'updated', threadId: thread.id, filePath: thread.filePath })
    return { thread }
  }))

  orca.panels.handle('notes.suggestionSource', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const source = await sourceFor(ws.workspacePath, cfg.storageDir, input.threadId)
    await checkActive()
    return source
  })

  function saveProposal(input: WorkspaceTarget, change: (target: ReviewTarget) => Promise<ReviewThread>) {
    return serialize(async () => {
      const { ws, cfg, author, checkActive } = await requireWorkspace(input)
      const thread = await change({ root: ws.workspacePath, dir: cfg.storageDir, author, checkActive })
      native.schedule()
      notifyPanels({ reason: 'updated', threadId: thread.id, filePath: thread.filePath })
      return { thread }
    })
  }

  orca.panels.handle('notes.addSuggestion', input => saveProposal(input, target => proposeChange(target, input)))
  orca.panels.handle('notes.decideSuggestion', input => saveProposal(input, target => decideChange(target, input)))

  orca.panels.handle('notes.recentRevisions', async input => {
    const { ws, checkActive } = await requireWorkspace(input)
    const commits = await recentRevisions(ws.workspacePath)
    await checkActive()
    return { commits }
  })

  orca.panels.handle('notes.compare', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const comparison = await compareRevisions(ws.workspacePath, cfg.storageDir, input.base)
    await checkActive()
    return comparison
  })

  orca.panels.handle('notes.documentDiff', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const result = await documentDiff(ws.workspacePath, cfg.storageDir, input.base, input.filePath)
    await checkActive()
    return result
  })

  orca.panels.handle('notes.findDocuments', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const threads = await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir, [], 'raw')
    const result = await scanMarkdownFiles(ws.workspacePath, cfg.storageDir, threads, input.query.trim().toLowerCase())
    await checkActive()
    return result
  })

  orca.panels.handle('notes.gitDiff', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const result = await gitDiff(ws.workspacePath, cfg.storageDir, input.threadId, input.staged)
    await checkActive()
    return result
  })

  orca.panels.handle('notes.previewLocation', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const result = await previewLocation(ws.workspacePath, cfg.storageDir, input)
    await checkActive()
    return result
  })

  orca.panels.handle('notes.reanchor', input => serialize(async () => {
    const { ws, cfg, checkActive, author, headCommit } = await requireWorkspace(input)
    const thread = await reanchor({ root: ws.workspacePath, dir: cfg.storageDir, author, checkActive }, input, headCommit)
    await refreshStatusBarAndNotify({ reason: 'updated', filePath: thread.filePath, threadId: thread.id })
    return { thread }
  }))

  orca.panels.handle('notes.previewMigration', async input => {
    const { ws, cfg, checkActive } = await requireWorkspace(input)
    const result = await previewMigration(ws.workspacePath, cfg.storageDir, input.fromFilePath, input.toFilePath, input.threadId)
    await checkActive()
    return result
  })

  orca.panels.handle('notes.migrateFilePath', input => serialize(async () => {
    const { ws, cfg, checkActive, author } = await requireWorkspace(input)
    const result = await migrate({ root: ws.workspacePath, dir: cfg.storageDir, author, checkActive }, input)
    if (result.migrated) await refreshStatusBarAndNotify({ reason: 'updated', filePath: input.toFilePath })
    return result
  }))

  orca.panels.handle('notes.exportSummary', async (input: ExportSummaryInput) => {
    const { ws, cfg } = await requireWorkspace(input)
    const { language } = await resolveCurrentLanguage(cfg)
    const all = await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir)
    const filtered = filterThreads(all, input.filter ?? {})
    const markdown = formatThreadsMarkdownSummary(filtered, {
      title: t(language, 'summaryTitle'),
      metaLine: t(language, 'summaryMeta', {
        workspace: ws.workspaceName || basename(ws.workspacePath),
        branch: ws.branch ?? '-',
        count: filtered.length
      }),
      openLabel: t(language, 'statusOpen'),
      resolvedLabel: t(language, 'statusResolved'),
      deletedReplyLabel: t(language, 'deletedReplyNotice'),
      proposalLabels: proposalLabels(language),
      categoryLabels: categoryLabels(language), ownerLabel: t(language, 'owner'),
      locationLabels: locationLabels(language)
    })
    const safeName = (ws.workspaceName || 'workspace').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'workspace'
    return {
      markdown,
      count: filtered.length,
      suggestedName: `${safeName}-review-notes.md`
    }
  })

  orca.panels.handle('notes.openDocument', async (input: OpenDocumentInput) => {
    const { ws } = await requireWorkspace(input)
    const relPath = normalizeRepoRelativePath(input.filePath)
    await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: relPath })
    return { opened: true as const }
  })

  // --- Commands & events ---

  orca.commands.register('gitReviewNotes.refresh', async () => {
    gitInfoCache = null
    await native.refresh()
    await refreshStatusBarAndNotify({ reason: 'external' })
    return 'Refreshed Git Review Notes'
  })

  orca.events.on('workspace.changed', async ({ context }) => {
    revision++
    ai.workspaceChanged(context)
    gitInfoCache = null
    await refreshStatusBarAndNotify({ reason: 'workspace' })
  })

  orca.settings.onDidChange(() => {
    revision++
    ai.reset()
    gitInfoCache = null
    void refreshStatusBarAndNotify({ reason: 'external' })
  })

  // Prime status bar on activation
  void refreshStatusBarAndNotify({ reason: 'workspace' })
}

export function deactivate(): void {
  for (const stop of stopWatchers) stop()
  stopWatchers.clear()
}
