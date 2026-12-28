import {
  atom,
  Badge,
  Button,
  Card,
  Box,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  Toolbar,
  type PanelContext
} from 'orca'
import {
  formatLineLabel,
  formatStatusAction,
  formatStatusLabel,
  resolveLanguage,
  t
} from './i18n'
import './protocol'
import { buildReplyTree, filterThreads, flattenReplyTree } from './thread-model'
import type { ResolvedLanguage, ReviewThread, ThreadStatus, WorkspaceSnapshot } from './types'

interface ReplyTargetState {
  threadId: string
  parentId: string | null
  parentAuthor: string
}

const snapshotAtom = atom<WorkspaceSnapshot | null>('snapshot', null)
const loadingAtom = atom<boolean>('loading', true)
const errorAtom = atom<string | null>('error', null)
const activeTabAtom = atom<'threads' | 'files'>('activeTab', 'threads')

const ALL_FILTER = '__all__'

// Filters
const showFiltersAtom = atom('showFilters', false)
const statusFilterAtom = atom<'all' | ThreadStatus>('statusFilter', 'all')
const fileFilterAtom = atom<string>('fileFilter', ALL_FILTER)
const authorFilterAtom = atom<string>('authorFilter', ALL_FILTER)
const searchQueryAtom = atom<string>('searchQuery', '')

// Reply composer state
const replyTargetAtom = atom<ReplyTargetState | null>('replyTarget', null)
const replyDraftAtom = atom<string>('replyDraft', '')
const busyAtom = atom<boolean>('busy', false)
const deleteTargetAtom = atom<{ threadId: string; replyId?: string; version: string } | null>('deleteTarget', null)
let refreshId = 0

// Quick new thread on a Markdown file from the Files tab
const newThreadFileAtom = atom<string | null>('newThreadFile', null)
const newThreadQuoteAtom = atom<string>('newThreadQuote', '')
const newThreadLineAtom = atom<string>('newThreadLine', '1')
const newThreadBodyAtom = atom<string>('newThreadBody', '')

function currentLang(snapshot: WorkspaceSnapshot | null): ResolvedLanguage {
  if (snapshot?.language) return snapshot.language
  return resolveLanguage('auto', env.locale)
}

function formatShortTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

function workspaceTarget() {
  const snap = read(snapshotAtom)
  if (!snap?.workspaceId || !snap.workspacePath) throw new Error(t(currentLang(snap), 'workspaceChanged'))
  return { workspaceId: snap.workspaceId, storageDir: snap.storageDir }
}

function resetWorkspaceState(): void {
  set(showFiltersAtom, false)
  set(fileFilterAtom, ALL_FILTER)
  set(authorFilterAtom, ALL_FILTER)
  set(statusFilterAtom, 'all')
  set(searchQueryAtom, '')
  set(replyTargetAtom, null)
  set(replyDraftAtom, '')
  set(deleteTargetAtom, null)
  set(newThreadFileAtom, null)
  set(newThreadQuoteAtom, '')
  set(newThreadLineAtom, '1')
  set(newThreadBodyAtom, '')
}

async function refreshSnapshot(rescan = false, signal?: AbortSignal): Promise<void> {
  const requestId = ++refreshId
  set(loadingAtom, read(snapshotAtom) === null)
  set(errorAtom, null)
  try {
    const snap = await plugin.request(
      'notes.getSnapshot',
      { locale: env.locale, rescan },
      signal ? { signal } : undefined
    )
    if (signal?.aborted || requestId !== refreshId) return
    const previous = read(snapshotAtom)
    if (previous && (previous.workspaceId !== snap.workspaceId || previous.storageDir !== snap.storageDir ||
        previous.workspacePath !== snap.workspacePath)) {
      resetWorkspaceState()
    }
    set(snapshotAtom, snap)
  } catch (err) {
    if (signal?.aborted || requestId !== refreshId) return
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    if (!signal?.aborted && requestId === refreshId) {
      set(loadingAtom, false)
    }
  }
}

export function setup(ctx: PanelContext): void {
  void refreshSnapshot(false, ctx.signal)

  ctx.subscriptions.push(
    plugin.on('notes.changed', () => {
      void refreshSnapshot(false, ctx.signal)
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      const current = read(snapshotAtom)
      if (current && current.workspaceId !== (context?.workspaceId ?? null)) {
        resetWorkspaceState()
        set(snapshotAtom, null)
      }
      void refreshSnapshot(false, ctx.signal)
    })
  )
}

async function handleSubmitReply(): Promise<void> {
  const target = read(replyTargetAtom)
  const body = read(replyDraftAtom).trim()
  if (!target || !body || read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.addReply', {
      ...workspaceTarget(),
      threadId: target.threadId,
      parentId: target.parentId,
      body
    })
    if (read(replyTargetAtom)?.threadId === target.threadId && read(replyDraftAtom).trim() === body) {
      set(replyTargetAtom, null)
      set(replyDraftAtom, '')
    }
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleToggleStatus(thread: ReviewThread): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const nextStatus: ThreadStatus = thread.status === 'resolved' ? 'open' : 'resolved'
    await plugin.request('notes.setStatus', {
      ...workspaceTarget(),
      threadId: thread.id,
      status: nextStatus
    })
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleDeleteThread(threadId: string, expectedUpdatedAt: string): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.deleteThread', { ...workspaceTarget(), threadId, expectedUpdatedAt })
    if (read(replyTargetAtom)?.threadId === threadId) {
      set(replyTargetAtom, null)
      set(replyDraftAtom, '')
    }
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleDeleteReply(threadId: string, replyId: string, expectedUpdatedAt: string): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.deleteReply', { ...workspaceTarget(), threadId, replyId, expectedUpdatedAt })
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleOpenDoc(filePath: string, threadId?: string): Promise<void> {
  set(errorAtom, null)
  try {
    await plugin.request('notes.openDocument', {
      ...workspaceTarget(),
      filePath,
      ...(threadId ? { threadId } : {})
    })
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleCreateQuickThread(): Promise<void> {
  const filePath = read(newThreadFileAtom)
  const body = read(newThreadBodyAtom).trim()
  if (!filePath || !body || read(busyAtom)) return
  const exact = read(newThreadQuoteAtom).trim()
  const parsedLine = Math.max(1, Number.parseInt(read(newThreadLineAtom), 10) || 1)
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.createThread', {
      ...workspaceTarget(),
      filePath,
      anchor: {
        exact,
        startLine: parsedLine,
        endLine: parsedLine
      },
      body
    })
    if (read(newThreadFileAtom) === filePath && read(newThreadBodyAtom).trim() === body) {
      set(newThreadFileAtom, null)
      set(newThreadQuoteAtom, '')
      set(newThreadLineAtom, '1')
      set(newThreadBodyAtom, '')
      set(activeTabAtom, 'threads')
    }
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

function renderDeleteButton(lang: ResolvedLanguage, thread: ReviewThread, replyId?: string) {
  return (
    <IconButton
      size="xs"
      variant="ghost"
      icon="delete"
      label={t(lang, replyId ? 'deleteReply' : 'deleteThread')}
      disabled={read(busyAtom)}
      onPress={() => set(deleteTargetAtom, { threadId: thread.id, version: thread.updatedAt, replyId })}
    />
  )
}

function renderDeleteConfirmation(lang: ResolvedLanguage, thread: ReviewThread, replyId?: string) {
  const { id: threadId, updatedAt: version } = thread
  const target = read(deleteTargetAtom)
  const busy = read(busyAtom)
  if (target?.threadId === threadId && target.replyId === replyId && target.version === version) {
    return (
      <Stack gap="xs">
        <Text size="xs" tone="danger">{t(lang, replyId ? 'confirmDeleteReply' : 'confirmDeleteThread')}</Text>
        <Row gap="xs" wrap>
          <Button size="xs" disabled={busy} onPress={() => set(deleteTargetAtom, null)}>
            {t(lang, 'cancel')}
          </Button>
          <Button
            size="xs"
            tone="danger"
            disabled={busy}
            onPress={() => {
              set(deleteTargetAtom, null)
              if (replyId) void handleDeleteReply(threadId, replyId, version)
              else void handleDeleteThread(threadId, version)
            }}
          >
            {t(lang, 'confirmDelete')}
          </Button>
        </Row>
      </Stack>
    )
  }
  return null
}

function renderThreadCard(thread: ReviewThread, lang: ResolvedLanguage) {
  const replyTarget = read(replyTargetAtom)
  const replyDraft = read(replyDraftAtom)
  const busy = read(busyAtom)
  const flatReplies = flattenReplyTree(buildReplyTree(thread.replies))
  const isReplyingHere = replyTarget?.threadId === thread.id
  const activeReplyCount = thread.replies.filter((r) => !r.deleted).length

  return (
    <Box key={thread.id} border radius="md" padding="md" background="card" gap="sm">
      <Box direction="row" align="center" gap="xs" wrap>
        <Box grow minWidth={80}>
          <Text weight="semibold" size="sm" truncate>{thread.filePath}</Text>
        </Box>
        <Box border radius="sm" shrink={false}>
          <Toolbar label={thread.filePath} gap="none">
            <IconButton
              size="xs"
              variant="ghost"
              icon="file-text"
              label={t(lang, 'openInReader')}
              onPress={() => void handleOpenDoc(thread.filePath, thread.id)}
            />
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                if (isReplyingHere && replyTarget.parentId === null) return
                set(replyTargetAtom, { threadId: thread.id, parentId: null, parentAuthor: thread.author.name })
                set(replyDraftAtom, '')
              }}
            >
              {t(lang, 'reply')}
            </Button>
            <IconButton
              size="xs"
              variant="ghost"
              icon={thread.status === 'resolved' ? 'refresh' : 'check'}
              label={t(lang, thread.status === 'resolved' ? 'reopen' : 'resolve')}
              disabled={busy}
              onPress={() => void handleToggleStatus(thread)}
            />
            {renderDeleteButton(lang, thread)}
          </Toolbar>
        </Box>
      </Box>

      {thread.anchor.exact ? (
        <Box direction="row" gap="sm" align="center">
          <Box width={2} height={16} shrink={false} border={thread.status === 'resolved' ? 'success' : 'warning'} />
          <Text size="xs" muted truncate>{thread.anchor.exact}</Text>
        </Box>
      ) : null}
      <Text size="sm">{thread.body}</Text>
      {renderDeleteConfirmation(lang, thread)}
      <Row gap="xs" align="center" wrap>
        <Text size="xs" tone={thread.status === 'resolved' ? 'success' : 'warning'}>
          {formatStatusLabel(lang, thread.status)}
        </Text>
        <Text size="xs" muted>
          {formatLineLabel(lang, thread.anchor.startLine, thread.anchor.endLine)} · {thread.author.name} · {formatShortTime(thread.createdAt)}
        </Text>
      </Row>

      {flatReplies.length > 0 ? (
        <Collapsible title={t(lang, 'repliesCount', { count: activeReplyCount })} defaultOpen>
          <Stack gap="sm">
            {flatReplies.map(({ reply, depth, parentAuthorName }) => {
              const prefix = depth > 0 ? `${'  '.repeat(Math.min(depth, 3))}↳ ` : ''
              const header = parentAuthorName
                ? `${prefix}${reply.author.name} → ${parentAuthorName} · ${formatShortTime(reply.updatedAt ?? reply.createdAt)}`
                : `${prefix}${reply.author.name} · ${formatShortTime(reply.updatedAt ?? reply.createdAt)}`

              return (
                <Stack key={reply.id} gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text size="xs" muted weight="medium" truncate>
                      {header}
                    </Text>
                    {!reply.deleted ? (
                      <Row gap="xs">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onPress={() => {
                            if (isReplyingHere && replyTarget.parentId === reply.id) return
                            set(replyTargetAtom, {
                              threadId: thread.id,
                              parentId: reply.id,
                              parentAuthor: reply.author.name
                            })
                            set(replyDraftAtom, '')
                          }}
                        >
                          {t(lang, 'reply')}
                        </Button>
                        {renderDeleteButton(lang, thread, reply.id)}
                      </Row>
                    ) : null}
                  </Row>
                  <Text size="sm" muted={Boolean(reply.deleted)}>
                    {reply.deleted ? t(lang, 'deletedReplyNotice') : reply.body}
                  </Text>
                  {renderDeleteConfirmation(lang, thread, reply.id)}
                </Stack>
              )
            })}
          </Stack>
        </Collapsible>
      ) : null}

      {isReplyingHere && replyTarget ? (
        <Stack gap="xs">
          <Separator />
          <Text size="xs" tone="accent" weight="medium">
            {t(lang, 'replyTo', { author: replyTarget.parentAuthor })}
          </Text>
          <Textarea
            label={t(lang, 'replyTo', { author: replyTarget.parentAuthor })}
            labelHidden
            rows={2}
            value={replyDraft}
            placeholder={t(lang, 'replyPlaceholder')}
            onChange={(val) => set(replyDraftAtom, val)}
            onSubmit={() => void handleSubmitReply()}
          />
          <Row gap="xs" justify="end">
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                set(replyTargetAtom, null)
                set(replyDraftAtom, '')
              }}
            >
              {t(lang, 'cancel')}
            </Button>
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              disabled={busy || !replyDraft.trim()}
              onPress={() => void handleSubmitReply()}
            >
              {t(lang, 'submitReply')}
            </Button>
          </Row>
        </Stack>
      ) : null}

      {thread.statusHistory.length > 0 ? (
        <Collapsible
          title={`${t(lang, 'statusHistoryTitle')} (${thread.statusHistory.length})`}
          defaultOpen={false}
        >
          <Stack gap="xs">
            {thread.statusHistory.map((entry) => (
              <Text key={entry.id} size="xs" muted>
                {`${entry.by.name} ${formatStatusAction(lang, entry.action)} · ${formatShortTime(entry.at)}`}
              </Text>
            ))}
          </Stack>
        </Collapsible>
      ) : null}
    </Box>
  )
}

export default function ReviewNotesPanel() {
  void env.theme
  const snapshot = read(snapshotAtom)
  const loading = read(loadingAtom)
  const error = read(errorAtom)
  const lang = currentLang(snapshot)
  const activeTab = read(activeTabAtom)
  const statusFilter = read(statusFilterAtom)
  const fileFilter = read(fileFilterAtom)
  const authorFilter = read(authorFilterAtom)
  const searchQuery = read(searchQueryAtom)
  const busy = read(busyAtom)

  if (loading && !snapshot) {
    return (
      <Stack gap="md" align="center">
        <Spinner label={t(lang, 'loading')} />
        <Text size="sm" muted>
          {t(lang, 'loading')}
        </Text>
      </Stack>
    )
  }

  if (!snapshot || !snapshot.workspacePath) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>{t(lang, 'appTitle')}</Heading>
          <IconButton
            icon="refresh"
            label={t(lang, 'refresh')}
            variant="ghost"
            onPress={() => void refreshSnapshot(true)}
          />
        </Row>
        {error ? <Text size="xs" tone="danger">{error}</Text> : null}
        <EmptyState
          icon="folder"
          title={t(lang, 'noWorkspaceTitle')}
          description={t(lang, 'noWorkspaceDesc')}
        />
      </Stack>
    )
  }

  const filteredThreads = filterThreads(snapshot.threads, {
    status: statusFilter,
    filePath: fileFilter !== ALL_FILTER ? fileFilter : undefined,
    author: authorFilter !== ALL_FILTER ? authorFilter : undefined,
    query: searchQuery || undefined
  })

  const fileOptions = [
    { value: ALL_FILTER, label: t(lang, 'allFiles') },
    ...Array.from(new Set(snapshot.threads.map((th) => th.filePath)))
      .sort((a, b) => a.localeCompare(b))
      .map((fp) => ({ value: fp, label: fp }))
  ]

  const authorOptions = [
    { value: ALL_FILTER, label: t(lang, 'allAuthors') },
    ...snapshot.authors.map((a) => ({ value: a, label: a }))
  ]

  const statusOptions = [
    { value: 'all', label: `${t(lang, 'statusAll')} (${snapshot.counts.total})` },
    { value: 'open', label: `${t(lang, 'statusOpen')} (${snapshot.counts.open})` },
    { value: 'resolved', label: `${t(lang, 'statusResolved')} (${snapshot.counts.resolved})` }
  ]

  const showFilters = read(showFiltersAtom)
  const hasFilters =
    statusFilter !== 'all' ||
    fileFilter !== ALL_FILTER ||
    authorFilter !== ALL_FILTER ||
    Boolean(searchQuery)

  const newThreadFile = read(newThreadFileAtom)
  const newThreadQuote = read(newThreadQuoteAtom)
  const newThreadLine = read(newThreadLineAtom)
  const newThreadBody = read(newThreadBodyAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Stack gap="none">
          <Heading level={2}>{t(lang, 'appTitle')}</Heading>
          <Text size="xs" muted>
            {t(lang, 'threadCountSummary', {
              open: snapshot.counts.open,
              resolved: snapshot.counts.resolved,
              replies: snapshot.counts.replies
            })}
          </Text>
        </Stack>
        <IconButton
          icon="refresh"
          label={t(lang, 'refresh')}
          variant="outline"
          size="sm"
          onPress={() => void refreshSnapshot(true)}
        />
      </Row>

      <Row justify="between" align="center" wrap gap="xs">
        <Text size="xs" muted>
          {t(lang, 'authorLabel', { author: snapshot.currentAuthor.name })}
        </Text>
        <Badge tone="neutral">{`${snapshot.storageDir}/threads/`}</Badge>
      </Row>

      {error ? (
        <Text size="xs" tone="danger">
          {error}
        </Text>
      ) : null}

      {snapshot.issues?.length > 0 ? (
        <Collapsible title={t(lang, 'issueTitle', { count: snapshot.issues.length })} defaultOpen>
          <Stack gap="xs">
            {snapshot.issues.map((issue) =>
              <Text key={issue.path} tone="warning" size="xs">{issue.path} · {t(lang, issue.reason)}</Text>
            )}
          </Stack>
        </Collapsible>
      ) : null}

      <Tabs
        label={t(lang, 'appTitle')}
        value={activeTab}
        onChange={(val) => set(activeTabAtom, val === 'files' ? 'files' : 'threads')}
      >
        <Tab
          value="threads"
          label={`${t(lang, 'threadsTab')} (${snapshot.counts.total})`}
          icon="file-text"
        >
          <Stack gap="sm">
            <Box direction="row" align="center" gap="xs">
              <Box grow minWidth={0}>
                <Input
                  label={t(lang, 'searchPlaceholder')}
                  labelHidden
                  type="search"
                  value={searchQuery}
                  placeholder={t(lang, 'searchPlaceholder')}
                  onChange={(val) => set(searchQueryAtom, val)}
                />
              </Box>
              <IconButton
                icon="filter"
                label={t(lang, 'filters')}
                variant={showFilters ? 'outline' : 'ghost'}
                size="sm"
                onPress={() => set(showFiltersAtom, !showFilters)}
              />
            </Box>

            {showFilters ? (
              <Stack gap="xs">
                <Row gap="xs" wrap>
                  <Select
                    label={t(lang, 'filterStatus')}
                    value={statusFilter}
                    options={statusOptions}
                    onChange={(val) =>
                      set(
                        statusFilterAtom,
                        val === 'open' || val === 'resolved' ? val : 'all'
                      )
                    }
                  />
                  <Select
                    label={t(lang, 'filterAuthor')}
                    value={authorFilter}
                    options={authorOptions}
                    onChange={(val) => set(authorFilterAtom, val)}
                  />
                </Row>

                {fileOptions.length > 1 ? (
                  <Select
                    label={t(lang, 'filterFile')}
                    value={fileFilter}
                    options={fileOptions}
                    onChange={(val) => set(fileFilterAtom, val)}
                  />
                ) : null}
              </Stack>
            ) : null}

            {hasFilters ? (
              <Row justify="end">
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => {
                    set(statusFilterAtom, 'all')
                    set(fileFilterAtom, ALL_FILTER)
                    set(authorFilterAtom, ALL_FILTER)
                    set(searchQueryAtom, '')
                  }}
                >
                  {t(lang, 'clearFilters')}
                </Button>
              </Row>
            ) : null}

            {snapshot.threads.length === 0 ? (
              <EmptyState
                icon="file-text"
                title={t(lang, 'emptyThreadsTitle')}
                description={t(lang, 'emptyThreadsDesc')}
              />
            ) : filteredThreads.length === 0 ? (
              <EmptyState
                icon="search"
                title={t(lang, 'emptyFilteredTitle')}
                description={t(lang, 'emptyFilteredDesc')}
              />
            ) : (
              <Stack gap="sm">
                {filteredThreads.map((thread) => renderThreadCard(thread, lang))}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab
          value="files"
          label={`${t(lang, 'markdownFilesTab')} (${snapshot.markdownFiles.length})`}
          icon="book"
        >
          <Stack gap="sm">
            {newThreadFile ? (
              <Card title={`${t(lang, 'newThreadOnFile')}: ${newThreadFile}`}>
                <Stack gap="xs">
                  <Input
                    label={t(lang, 'quoteOptional')}
                    value={newThreadQuote}
                    placeholder={t(lang, 'quoteOptional')}
                    onChange={(val) => set(newThreadQuoteAtom, val)}
                  />
                  <Input
                    label={t(lang, 'lineOptional')}
                    value={newThreadLine}
                    placeholder="1"
                    onChange={(val) => set(newThreadLineAtom, val)}
                  />
                  <Textarea
                    label={t(lang, 'newNoteTitle')}
                    labelHidden
                    rows={3}
                    value={newThreadBody}
                    placeholder={t(lang, 'newNotePlaceholder', { dir: snapshot.storageDir })}
                    onChange={(val) => set(newThreadBodyAtom, val)}
                    onSubmit={() => void handleCreateQuickThread()}
                  />
                  <Row gap="xs" justify="end">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onPress={() => set(newThreadFileAtom, null)}
                    >
                      {t(lang, 'cancel')}
                    </Button>
                    <Button
                      size="xs"
                      variant="solid"
                      tone="accent"
                      disabled={busy || !newThreadBody.trim()}
                      onPress={() => void handleCreateQuickThread()}
                    >
                      {t(lang, 'submitNote')}
                    </Button>
                  </Row>
                </Stack>
              </Card>
            ) : null}

            {snapshot.markdownFiles.length === 0 ? (
              <EmptyState
                icon="file"
                title={t(lang, 'noMarkdownFiles')}
              />
            ) : (
              <Stack gap="xs">
                {snapshot.markdownFiles.map((file) => (
                  <Card key={file.relativePath} title={file.fileName} description={file.relativePath}>
                    <Row justify="between" align="center" gap="xs" wrap>
                      <Row gap="xs">
                        {file.openCount > 0 ? (
                          <Badge tone="warning">
                            {`${t(lang, 'statusOpen')} ${file.openCount}`}
                          </Badge>
                        ) : null}
                        {file.resolvedCount > 0 ? (
                          <Badge tone="success">
                            {`${t(lang, 'statusResolved')} ${file.resolvedCount}`}
                          </Badge>
                        ) : null}
                      </Row>
                      <Row gap="xs">
                        <Button
                          size="xs"
                          variant="outline"
                          icon="add"
                          disabled={busy}
                          onPress={() => {
                            set(newThreadFileAtom, file.relativePath)
                            set(newThreadQuoteAtom, '')
                            set(newThreadLineAtom, '1')
                            set(newThreadBodyAtom, '')
                          }}
                        >
                          {t(lang, 'newThreadOnFile')}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="file-text"
                          onPress={() => void handleOpenDoc(file.relativePath)}
                        >
                          {t(lang, 'openFile')}
                        </Button>
                      </Row>
                    </Row>
                  </Card>
                ))}
              </Stack>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
