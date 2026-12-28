import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizeLanguageSetting, resolveLanguage, t } from './i18n'
import { createThreadWatcher } from './thread-watcher'
import './protocol'
import type {
  AddReplyInput,
  CreateThreadInput,
  DeleteReplyInput,
  DeleteThreadInput,
  GetSnapshotInput,
  NotesChangedEvent,
  OpenDocumentInput,
  ResolveDocumentInput,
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
  mutateThreadOnDisk,
  normalizeAuthor,
  normalizeRepoRelativePath,
  readAllThreadsFromDisk,
  sanitizeStorageDir,
  transitionThreadStatus,
  updateThreadBody,
  writeThreadToDisk
} from './store'
import type {
  LanguageSetting,
  ResolvedDocumentResult,
  ResolvedLanguage,
  ReviewAuthor,
  ReviewThread,
  ThreadReadIssue,
  WorkspaceMarkdownFile,
  WorkspaceSnapshot
} from './types'

const execFileAsync = promisify(execFile)

const MAX_SCAN_DEPTH = 7
const MAX_SCANNED_MDS = 300
const MAX_MD_BYTES = 2 * 1024 * 1024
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

interface PendingFocusHint {
  workspaceId: string
  filePath: string
  threadId?: string
  expiresAt: number
}

interface PluginSettingsSnapshot {
  languageSetting: LanguageSetting
  storageDir: string
  authorName: string
  authorEmail: string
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

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 1500,
      maxBuffer: 64 * 1024
    })
    const out = stdout.trim()
    return out || null
  } catch {
    return null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let revision = 0
  const watcher = createThreadWatcher(() => {
    void refreshStatusBarAndNotify({ reason: 'external' })
  })
  stopWatchers.add(watcher.close)
  let hostLocale: string | null = null
  let gitInfoCache: GitInfoCache | null = null
  let pendingFocusHint: PendingFocusHint | null = null
  let writeQueue: Promise<unknown> = Promise.resolve()
  const fileHashCache = new Map<string, string>()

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
        showResolvedInEditor: all.showResolvedInEditor !== false
      }
    } catch (err) {
      if (required) throw err
      return {
        languageSetting: 'auto',
        storageDir: DEFAULT_STORAGE_DIR,
        authorName: '',
        authorEmail: '',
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
      email: cfg.authorEmail || userEmail || undefined
    })

    return { author, headCommit }
  }

  async function scanMarkdownFiles(
    workspacePath: string,
    storageDir: string,
    threads: readonly ReviewThread[]
  ): Promise<WorkspaceMarkdownFile[]> {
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
    const rootAbs = resolve(workspacePath)
    const storagePath = resolve(rootAbs, storageDir)

    const walk = async (dirAbs: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCANNED_MDS) return
      let entries
      try {
        entries = await readdir(dirAbs, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (results.length >= MAX_SCANNED_MDS) break
        const name = entry.name
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(name) || join(dirAbs, name) === storagePath || name.startsWith('.')) {
            continue
          }
          await walk(join(dirAbs, name), depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        const ext = extname(name).toLowerCase()
        if (ext !== '.md' && ext !== '.markdown') continue

        const absPath = join(dirAbs, name)
        try {
          const info = await stat(absPath)
          if (info.size > MAX_MD_BYTES) continue
          const cacheKey = `${absPath}:${info.size}:${info.mtimeMs}`
          let sha256 = fileHashCache.get(cacheKey)
          if (!sha256) {
            const content = await readFile(absPath, 'utf8')
            sha256 = sha256Text(content)
            if (fileHashCache.size > 600) {
              const firstKey = fileHashCache.keys().next().value
              if (firstKey !== undefined) fileHashCache.delete(firstKey)
            }
            fileHashCache.set(cacheKey, sha256)
          }
          const relPath = relative(rootAbs, absPath).replace(/\\/g, '/')
          const counts = countsByFile.get(relPath) ?? { open: 0, resolved: 0 }
          results.push({
            relativePath: relPath,
            fileName: basename(relPath),
            sha256,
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
    return results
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
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings()])
    if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
    const { language } = await resolveCurrentLanguage(cfg)
    const threads = ws.workspacePath
      ? await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir)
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
      fileHashCache.clear()
      gitInfoCache = null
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
    const markdownFiles = await scanMarkdownFiles(ws.workspacePath, cfg.storageDir, threads)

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
      issues,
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
  }> {
    const version = revision
    const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings(true)])
    if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
    if (!ws.workspacePath) {
      throw makeHostError('unavailable', t((await resolveCurrentLanguage(cfg)).language, 'noWorkspaceTitle'))
    }
    if (!ws.workspaceId || ws.workspaceId !== input?.workspaceId ||
        (input.storageDir !== undefined && cfg.storageDir !== input.storageDir)) {
      throw makeHostError('conflict', t((await resolveCurrentLanguage(cfg)).language, 'workspaceChanged'))
    }
    const { author, headCommit } = await readGitInfo(ws.workspacePath, cfg)
    return {
      ws: { ...ws, workspaceId: ws.workspaceId, workspacePath: ws.workspacePath },
      cfg,
      author,
      headCommit
    }
  }

  // --- RPC handlers ---

  orca.panels.handle('notes.getSnapshot', async (input?: GetSnapshotInput) => {
    return buildSnapshot(input)
  })

  orca.panels.handle(
    'notes.resolveDocument',
    async (input: ResolveDocumentInput): Promise<ResolvedDocumentResult> => {
      const version = revision
      const [ws, cfg] = await Promise.all([resolveActiveWorkspace(), readSettings()])
      if (version === revision) watcher.follow(ws.workspacePath, cfg.storageDir)
      const { language } = await resolveCurrentLanguage(cfg, input.locale)
      const { author: currentAuthor, headCommit } = await readGitInfo(ws.workspacePath, cfg)

      if (!ws.workspacePath) {
        return {
          matchedPath: null,
          candidates: [],
          workspaceId: ws.workspaceId,
          workspaceName: ws.workspaceName,
          branch: ws.branch,
          storageDir: cfg.storageDir,
          currentAuthor,
          headCommit,
          language,
          showResolvedInEditor: cfg.showResolvedInEditor,
          issues: [],
          threads: [],
          focusThreadId: null
        }
      }

      const issues: ThreadReadIssue[] = []
      const allThreads = await readAllThreadsFromDisk(ws.workspacePath, cfg.storageDir, issues)
      const mdFiles = await scanMarkdownFiles(ws.workspacePath, cfg.storageDir, allThreads)
      const computedSha = input.sha256 || sha256Text(input.text ?? '')

      let matchedPath: string | null = null
      let focusThreadId: string | null = null
      const candidates = mdFiles.map((f) => f.relativePath)

      // 1. Honor explicit user binding if valid
      if (input.preferredPath && input.workspaceId === ws.workspaceId) {
        try {
          const normalized = normalizeRepoRelativePath(input.preferredPath)
          if (candidates.includes(normalized)) {
            matchedPath = normalized
          }
        } catch {
          // Ignore invalid preferredPath
        }
      }

      // 2. Check recent panel-open hint
      const now = Date.now()
      if (pendingFocusHint && (pendingFocusHint.expiresAt < now || pendingFocusHint.workspaceId !== ws.workspaceId)) {
        pendingFocusHint = null
      }
      if (!matchedPath && pendingFocusHint) {
        const hintFile = mdFiles.find((f) => f.relativePath === pendingFocusHint?.filePath)
        if (hintFile && hintFile.sha256 === computedSha) {
          matchedPath = hintFile.relativePath
          focusThreadId = pendingFocusHint.threadId ?? null
          pendingFocusHint = null
        }
      }

      // 3. Match by exact content sha256
      if (!matchedPath) {
        const shaMatches = mdFiles.filter((f) => f.sha256 === computedSha)
        if (shaMatches.length === 1) {
          matchedPath = shaMatches[0].relativePath
        }
      }

      // Apply pending focusThreadId if matchedPath aligns
      if (matchedPath && pendingFocusHint && pendingFocusHint.filePath === matchedPath) {
        focusThreadId = pendingFocusHint.threadId ?? null
        pendingFocusHint = null
      }

      const fileThreads = matchedPath
        ? allThreads.filter((item) => item.filePath === matchedPath)
        : []

      return {
        matchedPath,
        candidates,
        workspaceId: ws.workspaceId,
        workspaceName: ws.workspaceName,
        branch: ws.branch,
        storageDir: cfg.storageDir,
        currentAuthor,
        headCommit,
        language,
        showResolvedInEditor: cfg.showResolvedInEditor,
        issues,
        threads: fileThreads,
        focusThreadId
      }
    }
  )

  orca.panels.handle('notes.createThread', async (input: CreateThreadInput) => {
    return serialize(async () => {
      const { ws, cfg, author, headCommit } = await requireWorkspace(input)
      const anchor = {
        ...input.anchor,
        baseCommit: input.anchor.baseCommit ?? headCommit ?? undefined
      }
      let record: ReviewThread
      try {
        record = createThreadRecord({
          filePath: input.filePath,
          author,
          anchor,
          body: input.body
        })
      } catch (err) {
        throw makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
      }

      const saved = await writeThreadToDisk(ws.workspacePath, record, cfg.storageDir)
      await refreshStatusBarAndNotify({ reason: 'created', filePath: saved.filePath, threadId: saved.id })
      return { thread: saved }
    })
  })

  // Re-read and mutate under the per-thread lock, including physical leaf deletions.
  function updateThread(
    input: WorkspaceTarget & { threadId: string; expectedUpdatedAt?: string },
    reason: 'updated' | 'status' | 'replied',
    update: (thread: ReviewThread, author: ReviewAuthor) => ReviewThread
  ) {
    return serialize(async () => {
      const { ws, cfg, author } = await requireWorkspace(input)
      const thread = await mutateThreadOnDisk(ws.workspacePath, input.threadId, cfg.storageDir, (current) => {
        checkDeleteVersion(current, input.expectedUpdatedAt, cfg.languageSetting)
        try {
          return update(current, author)
        } catch (err) {
          throw makeHostError('invalid_params', err instanceof Error ? err.message : String(err))
        }
      })
      const event = { reason, filePath: thread.filePath, threadId: thread.id }
      if (reason === 'status') await refreshStatusBarAndNotify(event)
      else notifyPanels(event)
      return { thread }
    })
  }

  orca.panels.handle('notes.updateThread', (input: UpdateThreadInput) =>
    updateThread(input, 'updated', (thread) => updateThreadBody(thread, input.body))
  )

  orca.panels.handle('notes.setStatus', (input: SetStatusInput) =>
    updateThread(input, 'status', (thread, author) => {
      if (input.status !== 'open' && input.status !== 'resolved') throw new Error('Invalid thread status')
      return transitionThreadStatus(thread, input.status, author, input.note)
    })
  )

  function checkDeleteVersion(thread: ReviewThread, expected: string | undefined, language: LanguageSetting): void {
    if (expected !== undefined && expected !== thread.updatedAt) {
      throw makeHostError('conflict', t(resolveLanguage(language, hostLocale), 'confirmChanged'))
    }
  }

  orca.panels.handle('notes.deleteThread', (input: DeleteThreadInput) =>
    serialize(async () => {
      const { ws, cfg } = await requireWorkspace(input)
      await deleteThreadFromDisk(ws.workspacePath, input.threadId, cfg.storageDir, (thread) =>
        checkDeleteVersion(thread, input.expectedUpdatedAt, cfg.languageSetting)
      )
      await refreshStatusBarAndNotify({ reason: 'deleted', threadId: input.threadId })
      return { deleted: true as const, threadId: input.threadId }
    })
  )

  orca.panels.handle('notes.addReply', async (input: AddReplyInput) => {
    let replyId = ''
    const result = await updateThread(input, 'replied', (thread, author) => {
      const added = addReplyToThread(thread, { parentId: input.parentId, author, body: input.body })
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

  orca.panels.handle('notes.openDocument', async (input: OpenDocumentInput) => {
    const { ws } = await requireWorkspace(input)
    const relPath = normalizeRepoRelativePath(input.filePath)
    pendingFocusHint = {
      workspaceId: ws.workspaceId,
      filePath: relPath,
      threadId: input.threadId,
      expiresAt: Date.now() + 15_000
    }
    const hint = pendingFocusHint
    try {
      await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: relPath })
    } catch (err) {
      if (pendingFocusHint === hint) pendingFocusHint = null
      throw err
    }
    if (input.threadId) {
      try {
        orca.panels.post('notes.focusThread', {
          workspaceId: ws.workspaceId,
          filePath: relPath,
          threadId: input.threadId
        })
      } catch {
        // Ignore if editor is still booting; it will consume pendingFocusHint via resolveDocument
      }
    }
    return { opened: true as const }
  })

  // --- Commands & events ---

  orca.commands.register('gitReviewNotes.refresh', async () => {
    fileHashCache.clear()
    gitInfoCache = null
    await refreshStatusBarAndNotify({ reason: 'external' })
    return 'Refreshed Git Review Notes'
  })

  orca.events.on('workspace.changed', async () => {
    revision++
    fileHashCache.clear()
    gitInfoCache = null
    await refreshStatusBarAndNotify({ reason: 'workspace' })
  })

  orca.settings.onDidChange(() => {
    revision++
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
