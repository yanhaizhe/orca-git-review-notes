import {
  captureDrafts, draftButton, draftsByScopeAtom, editDraftAtom, editTargetAtom, finishDraft,
  newSavedAtom, newThreadBodyAtom, newThreadFileAtom, newThreadLineAtom, newThreadQuoteAtom,
  renderDrafts, replyDraftAtom, replyTargetAtom, resetShelf, resumeDrafts, retargetDraft, saveLocal, submissionAtom
} from './panel-drafts'
import {
  snapshotAtom,
  errorAtom,
  busyAtom,
  ALL_FILTER,
  optionQueriesAtom,
  pageAtom,
  currentLang,
  formatShortTime,
  workspaceTarget,
  saveCopy,
  pageOf,
  resetThreadPage,
  renderChoice,
  gitBadge,
  draftKey,
  sameWorkspace
} from './panel-common'
import {
  atom,
  Badge,
  Box,
  Button,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  Markdown,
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
  locationLabels,
  formatReplyTarget,
  formatStatusAction,
  formatStatusLabel,
  t,
  type MessageKey
} from './i18n'
import './protocol'
import { aiButton, renderAI, resetAI } from './panel-ai'
import {
  proposalFilter, proposalFilterAtom, proposalFilterLabel, renderSuggestions, resetProposals, suggestionsButton
} from './panel-suggestions'
import {
  clearRevisionFilter, comparisonButton, comparisonRefreshed, renderComparison, resetComparison, revisionFilter
} from './panel-incremental'
import {
  inbox, inboxBar, inboxFilters, renderTriage, resetInbox, resetInboxFilters, startInbox, unreadReply
} from './panel-inbox'
import { onGitRefresh, quickExport, renderGit, resetSharing, shareable, sharePreview } from './panel-share'
import {
  documentList, locationButton, locationFilter, locationFilterAtom, migrationPlan, migrationResult, renderDocumentSearch,
  renderLocation, renderMigration, resetLocations
} from './panel-locations'
import {
  buildReplyTree,
  filterThreads,
  formatThreadsMarkdownSummary,
  flattenReplyTree,
  replyExcerpt
} from './thread-model'
import type {
  NativeEditedThread,
  NativeSkippedImport,
  ResolvedLanguage,
  ReviewThread,
  ThreadGitStatus,
  ThreadStatus,
  WorkspaceSnapshot
} from './types'

const loadingAtom = atom<boolean>('loading', true)

const activeTabAtom = atom<'threads' | 'files' | 'git'>('activeTab', 'threads')

const THREADS_PER_PAGE = 8
const REPLIES_PER_PAGE = 5

// Filters
const showFiltersAtom = atom('showFilters', false)
const statusFilterAtom = atom<'all' | ThreadStatus>('statusFilter', 'all')
const fileFilterAtom = atom<string>('fileFilter', ALL_FILTER)
const authorFilterAtom = atom<string>('authorFilter', ALL_FILTER)
const searchQueryAtom = atom<string>('searchQuery', '')
const onlyUncommittedAtom = atom<boolean>('onlyUncommitted', false)

const deleteTargetAtom = atom<{ threadId: string; replyId?: string; version: string } | null>('deleteTarget', null)
const nativePreviewAtom = atom<{ threadId: string; version: string; body: string } | null>('nativePreview', null)
const mergePreviewAtom = atom<{ path: string; version: string; thread: ReviewThread } | null>('mergePreview', null)

const activeTextAtom = atom<string | null>('activeText', null)
let refreshId = 0

function skipReasonKey(reason: NativeSkippedImport['reason']): MessageKey {
  if (reason === 'tooLarge') return 'nativeSkipTooLarge'
  if (reason === 'symlink') return 'nativeSkipSymlink'
  if (reason === 'invalidPath') return 'nativeSkipInvalidPath'
  return 'nativeSkipUnreadable'
}

// Do not silently throw away an unsaved draft when changing reply/edit targets.
function canSwitchComposer() {
  const edit = read(editTargetAtom)
  if (!read(replyDraftAtom).trim() && (!edit || read(editDraftAtom).join('') === edit.originalBody)) return true
  set(errorAtom, t(currentLang(read(snapshotAtom)), 'finishNote'))
  return false
}

function resetWorkspaceState(): void {
  const current = read(snapshotAtom)
  const draft = captureDrafts()
  if (current?.workspacePath && (draft.replyBody || draft.editTarget ||
      (draft.file && (draft.quote || draft.newBody || draft.line !== '1')))) {
    set(draftsByScopeAtom, { ...read(draftsByScopeAtom), [draftKey(current)]: draft })
  }
  set(pageAtom, {})
  set(optionQueriesAtom, {})
  set(activeTextAtom, null)
  set(submissionAtom, null)
  set(showFiltersAtom, false)
  set(fileFilterAtom, ALL_FILTER)
  set(authorFilterAtom, ALL_FILTER)
  set(statusFilterAtom, 'all')
  set(searchQueryAtom, '')
  set(onlyUncommittedAtom, false)
  set(replyTargetAtom, null)
  set(replyDraftAtom, '')
  set(editTargetAtom, null)
  set(editDraftAtom, [''])
  set(deleteTargetAtom, null)
  resetLocations()
  resetShelf()
  resetSharing()
  resetInbox()
  resetComparison()
  resetProposals()
  resetAI()
  set(mergePreviewAtom, null)
  set(nativePreviewAtom, null)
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
    if (!previous || draftKey(previous) !== draftKey(snap)) {
      if (previous) resetWorkspaceState()
      if (snap.workspacePath) resumeDrafts(snap)
    }
    const local = read(nativePreviewAtom)
    if (local && (!snap.nativeReview?.enabled || !snap.nativeReview.editedThreads?.some(item =>
        item.threadId === local.threadId && item.editVersion === local.version))) {
      set(nativePreviewAtom, null)
    }
    const preview = read(mergePreviewAtom)
    if (preview && !snap.issues.some(issue => issue.conflict && issue.path === preview.path)) {
      set(mergePreviewAtom, null)
    }
    comparisonRefreshed()
    startInbox(snap)
    onGitRefresh(snap)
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
      if (current && (current.workspaceId !== (context?.workspaceId ?? null) ||
          (context?.branch && current.branch !== context.branch))) {
        resetWorkspaceState()
        set(snapshotAtom, null)
      }
      void refreshSnapshot(false, ctx.signal)
    })
  )
}

async function handleSubmitReply(resolveAfter = false): Promise<void> {
  const target = read(replyTargetAtom)
  const body = read(replyDraftAtom).trim()
  if (!target || !body || read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const scope = workspaceTarget()
    const payload = JSON.stringify([scope, target.threadId, target.parentId, body])
    const prior = read(submissionAtom)
    const requestId = prior?.payload === payload ? prior.requestId
      : 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2)
    set(submissionAtom, { payload, requestId })
    await plugin.request('notes.addReply', {
      ...scope,
      threadId: target.threadId,
      parentId: target.parentId,
      requestId,
      ...(resolveAfter ? { resolve: true } : {}),
      body
    })
    if (read(submissionAtom)?.requestId === requestId) {
      set(submissionAtom, null)
      if (read(replyTargetAtom)?.threadId === target.threadId && read(replyDraftAtom).trim() === body) {
        set(replyTargetAtom, null)
        set(replyDraftAtom, '')
      }
    }
    await refreshSnapshot(false)
    await finishDraft(target.savedId, currentLang(read(snapshotAtom)))
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleSaveEdit(): Promise<void> {
  const target = read(editTargetAtom)
  const body = read(editDraftAtom).join('').trim()
  if (!target || !body || body === target.originalBody.trim() || read(busyAtom)) return
  const currentThread = read(snapshotAtom)?.threads.find(th => th.id === target.threadId)
  const latest = target.replyId
    ? currentThread?.replies.find(r => r.id === target.replyId && !r.deleted)?.body : currentThread?.body
  if (latest !== target.originalBody) {
    set(errorAtom, t(currentLang(read(snapshotAtom)), 'editChanged'))
    return
  }
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const scope = workspaceTarget()
    if (target.replyId) {
      await plugin.request('notes.updateReply', {
        ...workspaceTarget(),
        threadId: target.threadId,
        replyId: target.replyId,
        expectedBody: target.originalBody,
        body
      })
    } else {
      await plugin.request('notes.updateThread', {
        ...workspaceTarget(),
        threadId: target.threadId,
        expectedBody: target.originalBody,
        body
      })
    }
    const current = read(editTargetAtom)
    if (
      sameWorkspace(scope) && current?.threadId === target.threadId &&
      current.replyId === target.replyId &&
      read(editDraftAtom).join('').trim() === body
    ) {
      set(editTargetAtom, null)
      set(editDraftAtom, [''])
    }
    await refreshSnapshot(false)
    await finishDraft(target.savedId, currentLang(read(snapshotAtom)))
  } catch (err) {
    if ((err as {code?: string})?.code === 'conflict') await refreshSnapshot()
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
    if (read(editTargetAtom)?.threadId === threadId) {
      set(editTargetAtom, null)
      set(editDraftAtom, [''])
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
    const editing = read(editTargetAtom)
    if (editing?.threadId === threadId && editing.replyId === replyId) {
      set(editTargetAtom, null)
      set(editDraftAtom, [''])
    }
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

async function setNativeReview(enabled: boolean) {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.setNativeReview', { ...workspaceTarget(), enabled })
    await refreshSnapshot()
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function previewNativeEdit(item: NativeEditedThread) {
  if (!item.editVersion || read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  set(nativePreviewAtom, null)
  try {
    const scope = workspaceTarget()
    const { body } = await plugin.request('notes.readNativeEdit', {
      ...scope, threadId: item.threadId, expectedEdit: item.editVersion
    })
    const snap = read(snapshotAtom)
    if (snap?.workspaceId === scope.workspaceId && snap.branch === scope.branch &&
        snap.storageDir === scope.storageDir && snap.nativeReview?.enabled &&
        snap.nativeReview.editedThreads?.some(n => n.threadId === item.threadId && n.editVersion === item.editVersion)) {
      set(nativePreviewAtom, { threadId: item.threadId, version: item.editVersion, body })
    }
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleResolveNativeEdit(item: NativeEditedThread, action: 'push' | 'restore'): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await plugin.request('notes.resolveNativeEdit', {
      ...workspaceTarget(), threadId: item.threadId, action,
      ...(item.editVersion ? { expectedEdit: item.editVersion } : {})
    })
    set(nativePreviewAtom, null)
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

async function handleResolveConflict(path: string, expectedVersion?: string): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const scope = workspaceTarget()
    set(mergePreviewAtom, null)
    if (!expectedVersion) {
      const preview = await plugin.request('notes.previewConflict', { ...scope, path })
      const snap = read(snapshotAtom)
      if (snap?.workspaceId === scope.workspaceId && snap.storageDir === scope.storageDir &&
          snap.branch === scope.branch && snap.issues.some(issue => issue.path === path && issue.conflict)) {
        set(mergePreviewAtom, { ...preview, path })
      }
      return
    }
    await plugin.request('notes.resolveConflict', { ...scope, path, expectedVersion })
    await refreshSnapshot(false)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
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
    const scope = workspaceTarget()
    const savedId = read(newSavedAtom)
    await plugin.request('notes.createThread', {
      ...scope,
      filePath,
      anchor: {
        exact,
        startLine: parsedLine,
        endLine: parsedLine
      },
      body
    })
    if (sameWorkspace(scope) && read(newThreadFileAtom) === filePath && read(newThreadBodyAtom).trim() === body &&
        read(newThreadQuoteAtom).trim() === exact && Math.max(1, Number.parseInt(read(newThreadLineAtom), 10) || 1) === parsedLine) {
      set(newSavedAtom, null)
      set(newThreadFileAtom, null)
      set(newThreadQuoteAtom, '')
      set(newThreadLineAtom, '1')
      set(newThreadBodyAtom, '')
      set(activeTabAtom, 'threads')
    }
    await refreshSnapshot(false)
    await finishDraft(savedId, currentLang(read(snapshotAtom)))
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

// Never seed a Textarea with an over-limit value. Orca drops the value,
// which could otherwise turn a long existing body into an empty editor.
function startEdit(body: string) {
  set(pageAtom, { ...read(pageAtom), edit: 0 })
  set(editDraftAtom, body.length > 16384 ? body.match(/[\s\S]{1,6000}/gu) ?? [''] : [body])
}

function renderEditForm(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage, originalBody: string) {
  const parts = read(editDraftAtom)
  const page = pageOf(parts, 'edit', 1, lang)
  const editDraft = parts.join('')
  const target = read(editTargetAtom)
  const stale = target && target.originalBody !== originalBody
  const busy = read(busyAtom)
  const unchanged = !editDraft.trim() || editDraft.trim() === originalBody.trim()
  return (
    <Stack gap="xs">
      {saveLocal('edit', snapshot, lang)}
      {stale ? (
        <Stack gap="xs">
          <Text size="xs" tone="warning">{t(lang, 'editChanged')}</Text>
          <Text weight="medium" size="xs">{t(lang, 'editLatest')}</Text>
          {renderBodyContent(originalBody, 'edit-current')}
          <Button size="xs" disabled={busy} onPress={() => {
            set(editTargetAtom, { ...target, originalBody })
            set(errorAtom, null)
          }}>{t(lang, 'editRebase')}</Button>
        </Stack>
      ) : null}
      <Textarea
        label={t(lang, 'writeNote')}
        labelHidden
        rows={parts.length > 1 ? 10 : 3}
        value={page.items[0]}
        maxLength={16384}
        placeholder={t(lang, 'writeNote')}
        onChange={(val) => {
          const next = [...read(editDraftAtom)]
          next[page.index] = val
          set(editDraftAtom, next)
        }}
        onSubmit={() => void handleSaveEdit()}
      />
      {parts.length > 1 ? <Text size="xs" muted>{t(lang, 'editSections')}</Text> : null}
      {page.controls}
      <Row gap="xs" justify="end">
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onPress={() => {
            set(editTargetAtom, null)
            set(editDraftAtom, [''])
          }}
        >
          {t(lang, 'cancel')}
        </Button>
        <Button
          size="xs"
          variant="solid"
          tone="accent"
          disabled={busy || unchanged || Boolean(stale)}
          onPress={() => void handleSaveEdit()}
        >
          {t(lang, 'save')}
        </Button>
      </Row>
    </Stack>
  )
}

function renderBodyContent(body: string, key: string, plain = false) {
  if (body.length > 1000) {
    const lang = currentLang(read(snapshotAtom))
    const expanded = read(activeTextAtom) === key
    const chunks = expanded ? pageOf(body.match(/[\s\S]{1,3000}/gu) ?? [], 'text:' + key, 1, lang) : null
    return (
      <Stack gap="xs">
        <Text size="sm">{chunks?.items[0] ?? replyExcerpt(body, 480)}</Text>
        {chunks?.controls}
        <Button size="xs" variant="ghost" onPress={() => set(activeTextAtom, expanded ? null : key)}>
          {t(lang, expanded ? 'collapseText' : 'viewFull')}
        </Button>
      </Stack>
    )
  }
  return !plain && /[`*_[\]#>\n]|https?:\/\//.test(body) ? <Markdown content={body} /> : <Text size="sm">{body}</Text>
}

function clearFilters() {
  resetInboxFilters()
  clearRevisionFilter()
  set(proposalFilterAtom, 'all')
  set(locationFilterAtom, 'all')
  set(pageAtom, {})
  set(optionQueriesAtom, {})
  set(statusFilterAtom, 'all')
  set(fileFilterAtom, ALL_FILTER)
  set(authorFilterAtom, ALL_FILTER)
  set(searchQueryAtom, '')
  set(onlyUncommittedAtom, false)
}

const nativeBlockMessage: Record<NonNullable<NativeEditedThread['blocked']>, MessageKey> = {
  changed: 'nativeEditChanged', unavailable: 'nativeSourceMissing',
  summary: 'nativeSummaryReadOnly', truncated: 'nativeSummaryReadOnly'
}

function renderNativeEdit(item: NativeEditedThread, snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const busy = read(busyAtom)
  const preview = read(nativePreviewAtom)
  const open = preview && preview.threadId === item.threadId && preview.version === item.editVersion
  const thread = open ? snapshot.threads.find(th => th.id === item.threadId) : undefined
  const canRestore = item.blocked !== 'unavailable' && Boolean(item.editVersion)
  return (
    <Stack key={item.editVersion ?? item.threadId} gap="xs">
      <Text size="xs" muted truncate>{item.filePath} · {item.threadId}</Text>
      {item.blocked ? <Text size="xs" tone="warning">{t(lang, nativeBlockMessage[item.blocked])}</Text> : null}
      <Row gap="xs" wrap>
        {item.editVersion ? (
          <Button size="xs" variant="ghost" disabled={busy}
            onPress={() => open ? set(nativePreviewAtom, null) : void previewNativeEdit(item)}>
            {t(lang, open ? 'closePreview' : 'nativeCheck')}
          </Button>
        ) : null}
        <Button size="xs" variant="outline" tone="accent" disabled={busy || Boolean(item.blocked)}
          onPress={() => void handleResolveNativeEdit(item, 'push')}>
          {t(lang, 'nativePushEdit')}
        </Button>
        {!open ? (
          <Button size="xs" variant="ghost" disabled={busy || !canRestore}
            onPress={() => void previewNativeEdit(item)}>
            {t(lang, 'nativeRestoreCard')}
          </Button>
        ) : null}
      </Row>
      {open ? (
        <Stack gap="xs">
          <Text size="xs" weight="medium">{t(lang, 'nativeLocal')}</Text>
          {renderBodyContent(preview.body, 'local:' + preview.version, true)}
          <Button size="xs" disabled={busy}
            onPress={() => void saveCopy(item.threadId + '-local', preview.body)}>
            {t(lang, 'nativeBackup')}
          </Button>
          {thread ? (
            <Stack gap="xs">
              <Text size="xs" weight="medium">{t(lang, 'nativeGitBody')}</Text>
              {renderBodyContent(thread.body, 'original:' + preview.version, true)}
            </Stack>
          ) : null}
          {canRestore ? (
            <Stack gap="xs">
              <Text size="xs" tone="warning">{t(lang, 'nativeReplacement')}</Text>
              <Button size="xs" variant="outline" tone="danger" disabled={busy}
                onPress={() => void handleResolveNativeEdit(item, 'restore')}>
                {t(lang, 'nativeConfirm')}
              </Button>
            </Stack>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  )
}

function replyPage(thread: ReviewThread, lang: ResolvedLanguage, unread?: Set<string>) {
  const flat = flattenReplyTree(buildReplyTree(thread.replies))
  const query = read(searchQueryAtom).trim().toLowerCase()
  const match = query ? flat.findIndex(({ reply }) =>
    !reply.deleted && (reply.author.name + ' ' + reply.body).toLowerCase().includes(query)) :
    unread ? flat.findIndex(({ reply }) => unread.has(reply.id)) : 0
  const page = pageOf(flat, (unread ? 'unread:' : 'replies:') + thread.id, REPLIES_PER_PAGE, lang, Math.floor(match / REPLIES_PER_PAGE))
  return { ...page, flat }
}

// A filter, changing sort order, or removal of a target must not leave the
// composer unreachable and block all further replies.
function hiddenDraft(snapshot: WorkspaceSnapshot, visible: ReviewThread[], lang: ResolvedLanguage) {
  const edit = read(editTargetAtom)
  const reply = read(replyTargetAtom)
  const threadId = edit?.threadId ?? reply?.threadId
  const replyId = edit?.replyId ?? reply?.parentId
  if (!threadId) return null
  const index = snapshot.threads.findIndex(th => th.id === threadId)
  const thread = snapshot.threads[index]
  const replies = thread && replyId ? replyPage(thread, lang) : null
  const offset = replies?.flat.findIndex(item => item.reply.id === replyId && !item.reply.deleted) ?? 0
  const removed = !thread || offset < 0
  if (!removed && visible.includes(thread) && (!replies || replies.items.some(r => r.reply.id === replyId))) return null
  const draft = edit ? read(editDraftAtom).join('') : read(replyDraftAtom)
  if (!draft && !removed) return null
  return (
    <Stack gap="xs">
      <Text size="xs" tone="warning">{t(lang, removed ? 'draftRemoved' : 'draftHidden')}</Text>
      <Row gap="xs" wrap>
        {removed ? (
          <Button size="xs" onPress={() => void saveCopy('review-draft', draft)}>{t(lang, 'saveDraft')}</Button>
        ) : (
          <Button size="xs" onPress={() => {
            clearFilters()
            set(pageAtom, { ...read(pageAtom), threads: Math.floor(index / THREADS_PER_PAGE),
              ['replies:' + threadId]: Math.floor(offset / REPLIES_PER_PAGE) })
            set(activeTabAtom, 'threads')
          }}>{t(lang, 'resumeDraft')}</Button>
        )}
        <Button size="xs" variant="ghost" disabled={read(busyAtom)} onPress={() => {
          set(editTargetAtom, null)
          set(editDraftAtom, [''])
          set(replyTargetAtom, null)
          set(replyDraftAtom, '')
          set(submissionAtom, null)
          set(errorAtom, null)
        }}>{t(lang, 'cancel')}</Button>
      </Row>
    </Stack>
  )
}

function renderThreadCard(
  view: ReturnType<typeof inbox>,
  snapshot: WorkspaceSnapshot,
  thread: ReviewThread,
  lang: ResolvedLanguage,
  gitStatus?: ThreadGitStatus
) {
  const replyTarget = read(replyTargetAtom)
  const replyDraft = read(replyDraftAtom)
  const editTarget = read(editTargetAtom)
  const busy = read(busyAtom)
  const location = thread.currentLocation ?? thread.anchor
  const replies = replyPage(thread, lang, view.filter === 'unread' || view.filter === 'newReplies'
    ? view.items.get(thread.id)?.replyIds : undefined)
  const flatReplies = replies.flat
  const history = pageOf([...thread.statusHistory].reverse(), 'history:' + thread.id, 8, lang)
  const isReplyingHere = replyTarget?.threadId === thread.id
  const isEditingMain = editTarget?.threadId === thread.id && !editTarget.replyId
  const targetItem =
    isReplyingHere && replyTarget.parentId
      ? flatReplies.find((item) => item.reply.id === replyTarget.parentId)
      : undefined
  const targetTitle = targetItem
    ? formatReplyTarget(lang, targetItem)
    : t(lang, 'replyTo', { author: replyTarget?.parentAuthor ?? '' })
  const activeReplyCount = thread.replies.filter((r) => !r.deleted).length
  const composer = isReplyingHere && (!replyTarget.parentId || (targetItem && !targetItem.reply.deleted)) ? (
    <Stack gap="xs">
      <Separator />
      <Text size="xs" tone="accent" weight="medium">
        {targetTitle}
      </Text>
      {targetItem && !targetItem.reply.deleted && targetItem.reply.body.length > 100 ? (
        <Text size="xs" muted truncate>{replyExcerpt(targetItem.reply.body)}</Text>
      ) : null}
      <Textarea
        label={targetTitle}
        labelHidden
        rows={2}
        maxLength={16384}
        value={replyDraft}
        placeholder={t(lang, 'replyPlaceholder')}
        onChange={(val) => set(replyDraftAtom, val)}
        onSubmit={() => void handleSubmitReply(false)}
      />
      {saveLocal('reply', snapshot, lang)}
      <Row gap="xs" justify="end" wrap>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onPress={() => {
            set(replyTargetAtom, null)
            set(submissionAtom, null)
            set(replyDraftAtom, '')
          }}
        >
          {t(lang, 'cancel')}
        </Button>
        {thread.status === 'open' ? (
          <Button
            size="xs"
            variant="outline"
            tone="success"
            disabled={busy || !replyDraft.trim()}
            onPress={() => void handleSubmitReply(true)}
          >
            {t(lang, 'submitReplyAndResolve')}
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="solid"
          tone="accent"
          disabled={busy || !replyDraft.trim()}
          onPress={() => void handleSubmitReply(false)}
        >
          {t(lang, 'submitReply')}
        </Button>
      </Row>
    </Stack>
  ) : null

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
                if (!canSwitchComposer()) return
                set(editTargetAtom, null)
                set(editDraftAtom, [''])
                set(replyTargetAtom, { threadId: thread.id, parentId: null, parentAuthor: thread.author.name })
                set(replyDraftAtom, '')
              }}
            >
              {t(lang, 'reply')}
            </Button>
            <IconButton
              size="xs"
              variant="ghost"
              icon="edit"
              label={t(lang, 'editThread')}
              disabled={busy}
              onPress={() => {
                if (!canSwitchComposer()) return
                set(replyTargetAtom, null)
                set(replyDraftAtom, '')
                set(editTargetAtom, { threadId: thread.id, originalBody: thread.body })
                startEdit(thread.body)
              }}
            />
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
          <Text size="xs" muted truncate>{replyExcerpt(thread.anchor.exact, 240)}</Text>
        </Box>
      ) : null}
      {isEditingMain ? renderEditForm(snapshot, lang, thread.body) : renderBodyContent(thread.body, thread.id)}
      {renderDeleteConfirmation(lang, thread)}
      <Row gap="xs" align="center" wrap>
        <Text size="xs" tone={thread.status === 'resolved' ? 'success' : 'warning'}>
          {formatStatusLabel(lang, thread.status)}
        </Text>
        {gitStatus ? (
          <Badge tone={gitStatus === 'untracked' ? 'accent' : 'warning'}>
            {t(lang, gitBadge[gitStatus])}
          </Badge>
        ) : null}
        <Text size="xs" muted>
          {formatLineLabel(lang, location.startLine, location.endLine)} · {thread.author.name} · {formatShortTime(thread.createdAt)}
        </Text>
      </Row>

      {renderTriage(view, thread, lang, refreshSnapshot)}
      <Row gap="xs" wrap align="center">
        {locationButton(thread, snapshot, lang)}
        {suggestionsButton(thread, lang)}
      </Row>
      {renderLocation(thread, snapshot, lang, refreshSnapshot)}
      {renderSuggestions(view, snapshot, thread, lang, refreshSnapshot)}
      {gitStatus === 'unmerged' ? <Text size="xs" tone="warning">{t(lang, 'mergePending')}</Text> : null}
      {!targetItem ? composer : null}

      {flatReplies.length > 0 ? (
        <Collapsible title={t(lang, 'repliesCount', { count: activeReplyCount })} defaultOpen>
          <Stack gap="sm">
            {replies.items.map(({ reply, depth, label, parent }) => {
              const isEditingReply = !reply.deleted && editTarget?.threadId === thread.id && editTarget.replyId === reply.id
              return (
                <Box key={reply.id} direction="row" align="stretch" gap="xs">
                  {parent ? (
                    <Box direction="row" align="stretch" shrink={false}>
                      <Box width={Math.min(depth, 3) * 9} />
                      <Box width={2} border="accent" />
                    </Box>
                  ) : null}
                  <Box grow minWidth={0} gap="xs">
                    <Box direction="row" align="center" gap="xs">
                      <Text size="xs" tone="accent" weight="medium">{label}</Text>
                      <Box grow minWidth={0}>
                        <Text size="xs" muted weight="medium" truncate>
                          {`${reply.author.name} · ${formatShortTime(reply.updatedAt ?? reply.createdAt)}`}
                        </Text>
                      </Box>
                      {!reply.deleted ? (
                        <Row gap="xs">
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={() => {
                              if (isReplyingHere && replyTarget.parentId === reply.id) return
                              if (!canSwitchComposer()) return
                              set(editTargetAtom, null)
                              set(editDraftAtom, [''])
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
                          <IconButton
                            size="xs"
                            variant="ghost"
                            icon="edit"
                            label={t(lang, 'editReply')}
                            disabled={busy}
                            onPress={() => {
                              if (!canSwitchComposer()) return
                              set(replyTargetAtom, null)
                              set(replyDraftAtom, '')
                              set(editTargetAtom, {
                                threadId: thread.id,
                                replyId: reply.id,
                                originalBody: reply.body
                              })
                              startEdit(reply.body)
                            }}
                          />
                          {renderDeleteButton(lang, thread, reply.id)}
                        </Row>
                      ) : null}
                    </Box>
                    {parent ? (
                      <Text size="xs" muted truncate>{'↳ ' + formatReplyTarget(lang, parent)}</Text>
                    ) : null}
                    {unreadReply(view, thread, reply.id, lang)}
                    {isEditingReply ? (
                      renderEditForm(snapshot, lang, reply.body)
                    ) : reply.deleted ? (
                      <Text size="sm" muted>{t(lang, 'deletedReplyNotice')}</Text>
                    ) : (
                      renderBodyContent(reply.body, thread.id + ':' + reply.id)
                    )}
                    {renderDeleteConfirmation(lang, thread, reply.id)}
                    {targetItem?.reply.id === reply.id ? composer : null}
                  </Box>
                </Box>
              )
            })}
          </Stack>
          {replies.controls}
        </Collapsible>
      ) : null}

      {thread.statusHistory.length > 0 ? (
        <Collapsible
          title={`${t(lang, 'statusHistoryTitle')} (${thread.statusHistory.length})`}
          defaultOpen={false}
        >
          <Stack gap="xs">
            {history.items.map((entry) => (
              <Text key={entry.id} size="xs" muted>
                {`${entry.by.name} ${formatStatusAction(lang, entry.action)} · ${formatShortTime(entry.at)}${entry.note ? ` · ${replyExcerpt(entry.note, 160)}` : ''}`}
              </Text>
            ))}
            {history.controls}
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
  const rawFileFilter = read(fileFilterAtom)
  const rawAuthorFilter = read(authorFilterAtom)
  const searchQuery = read(searchQueryAtom)
  const onlyUncommitted = read(onlyUncommittedAtom)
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

  const fileValues = Array.from(new Set(snapshot.threads.map((th) => th.filePath))).sort((a, b) =>
    a.localeCompare(b)
  )
  const fileFilter = rawFileFilter
  const authorFilter = rawAuthorFilter
  const gitStatusByThread = snapshot.gitStatusByThread ?? {}
  const pending = (id: string) => Boolean(gitStatusByThread[id]) && gitStatusByThread[id] !== 'ignored'
  const pendingIds = Object.keys(gitStatusByThread).filter(pending)
  const uncommittedCount = pendingIds.length
  const deleted = pageOf(pendingIds.filter(id => gitStatusByThread[id] === 'deleted'), 'deleted', 5, lang)

  const baseFiltered = filterThreads(snapshot.threads, {
    status: statusFilter,
    location: read(locationFilterAtom),
    suggestions: read(proposalFilterAtom),
    filePath: fileFilter !== ALL_FILTER ? fileFilter : undefined,
    author: authorFilter !== ALL_FILTER ? authorFilter : undefined,
    query: searchQuery || undefined
  })
  const reviewed = revisionFilter(onlyUncommitted ? baseFiltered.filter(th => pending(th.id)) : baseFiltered, lang)
  const view = inbox(snapshot, reviewed.threads, lang)
  const filteredThreads = view.visible
  const threadPage = pageOf(filteredThreads, 'threads', THREADS_PER_PAGE, lang)
  const documents = documentList(snapshot)
  const filePage = pageOf(documents.files, 'files', 25, lang)

  const statusOptions = [
    { value: 'all', label: `${t(lang, 'statusAll')} (${snapshot.counts.total})` },
    { value: 'open', label: `${t(lang, 'statusOpen')} (${snapshot.counts.open})` },
    { value: 'resolved', label: `${t(lang, 'statusResolved')} (${snapshot.counts.resolved})` }
  ]

  const showFilters = read(showFiltersAtom)
  const hasFilters =
    statusFilter !== 'all' || read(locationFilterAtom) !== 'all' || view.filters.length > 0 || !!reviewed.label ||
    read(proposalFilterAtom) !== 'all' || fileFilter !== ALL_FILTER ||
    authorFilter !== ALL_FILTER ||
    Boolean(searchQuery) ||
    onlyUncommitted

  const newThreadFile = read(newThreadFileAtom)
  const newThreadQuote = read(newThreadQuoteAtom)
  const newThreadLine = read(newThreadLineAtom)
  const newThreadBody = read(newThreadBodyAtom)
  const native = snapshot.nativeReview
  const missingFiles = snapshot.missingFiles ?? []
  const missing = pageOf(missingFiles, 'missing', 2, lang)
  const preview = read(mergePreviewAtom)
  const issues = pageOf(snapshot.issues ?? [], 'issues', 6, lang)
  const edited = pageOf(native?.editedThreads ?? [], 'edited', 5, lang)
  const skipped = pageOf(native?.skippedImports ?? [], 'skipped', 6, lang)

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
        <Row gap="xs">
          {activeTab !== 'git' && shareable(filteredThreads).length > 0 ? (
            <IconButton
              icon="download"
              label={t(lang, 'exportSummary')}
              variant="outline"
              size="sm"
              disabled={busy}
              onPress={() => quickExport(snapshot, filteredThreads, lang)}
            />
          ) : null}
          <IconButton
            icon="refresh"
            label={t(lang, 'refresh')}
            variant="outline"
            size="sm"
            onPress={() => void refreshSnapshot(true)}
          />
        </Row>
      </Row>

      <Row justify="between" align="center" wrap gap="xs">
        <Text size="xs" muted>
          {t(lang, 'authorLabel', { author: snapshot.currentAuthor.name })}
        </Text>
        <Row gap="xs" wrap>
          {uncommittedCount > 0 ? (
            <Badge tone="accent">{t(lang, 'gitUncommittedCount', { count: uncommittedCount })}</Badge>
          ) : null}
          {snapshot.branch ? <Badge tone="neutral">{t(lang, 'branchName', { branch: snapshot.branch })}</Badge> : null}
          <Badge tone="neutral">{`${snapshot.storageDir}/threads/`}</Badge>
        </Row>
      </Row>

      {error ? (
        <Text size="xs" tone="danger">
          {error}
        </Text>
      ) : null}

      {snapshot.gitStatusUnavailable ? <Text size="xs" tone="warning">{t(lang, 'gitUnknown')}</Text> : null}
      {deleted.items.length ? (
        <Stack gap="xs">
          {deleted.items.map(id => (
            <Text key={id} size="xs" tone="warning">{`${t(lang, 'gitDeleted')} · ${snapshot.storageDir}/threads/${id}.json`}</Text>
          ))}
          {deleted.controls}
        </Stack>
      ) : null}

      {native ? (
        <Stack gap="xs">
          <Collapsible
            title={native.enabled ? t(lang, 'nativeActive', { count: native.shown }) : t(lang, 'nativeTitle')}
            defaultOpen={!native.enabled && snapshot.counts.total === 0}
          >
            <Stack gap="xs">
              <Text size="xs">{t(lang, native.enabled ? 'nativeControls' : 'nativeDetails')}</Text>
              <Text size="xs" muted>{t(lang, 'nativeDelivery')}</Text>
              <Row>
                <Button
                  size="xs"
                  disabled={busy || Boolean(native.cleanupPending)}
                  variant={native.enabled ? 'outline' : 'solid'}
                  tone={native.enabled ? 'neutral' : 'accent'}
                  onPress={() => void setNativeReview(!native.enabled)}
                >
                  {t(lang, native.enabled ? 'nativeDisable' : 'nativeEnable')}
                </Button>
              </Row>
            </Stack>
          </Collapsible>
          {native.enabled ? <Text size="xs" muted>{t(lang, 'nativeHint')}</Text> : null}
          {native.disabledReason === 'storageDirChanged' ? (
            <Text size="xs" tone="warning">{t(lang, 'nativeDisabledStorageChanged')}</Text>
          ) : null}
          {native.unavailable ? <Text size="xs" tone="warning">{t(lang, 'nativeError')}</Text> : null}
          {native.cleanupPending ? <Text size="xs" tone="warning">{t(lang, 'nativeCleanup')}</Text> : null}
          {native.enabled && native.edited ? (
            <Stack gap="xs">
              <Text size="xs" tone="warning">{t(lang, 'nativeEdited', { count: native.edited })}</Text>
              {native.editedThreads?.length ? (
                <Stack gap="xs">
                  {edited.items.map(item => renderNativeEdit(item, snapshot, lang))}
                  {edited.controls}
                </Stack>
              ) : null}
            </Stack>
          ) : null}
          {native.skippedImports?.length ? (
            <Collapsible title={t(lang, 'nativeSkippedTitle', { count: native.skippedImports.length })} defaultOpen>
              <Stack gap="xs">
                {skipped.items.map((item) => (
                  <Text key={`${item.reason}:${item.filePath}`} size="xs" tone="warning">
                    {`${item.filePath} · ${t(lang, skipReasonKey(item.reason))}`}
                  </Text>
                ))}
                {skipped.controls}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
      ) : null}

      {snapshot.issues?.length > 0 ? (
        <Collapsible title={t(lang, 'issueTitle', { count: snapshot.issues.length })} defaultOpen>
          <Stack gap="xs">
            {issues.items.map((issue) => (
              <Row key={issue.path} justify="between" align="center" gap="xs" wrap>
                <Text tone="warning" size="xs">{issue.path} · {t(lang, issue.reason)}</Text>
                {issue.conflict ? (
                  preview?.path === issue.path ? (
                    <Stack gap="xs">
                      <Text size="sm" weight="medium">{preview.thread.filePath} · {formatStatusLabel(lang, preview.thread.status)}</Text>
                      <Text size="xs">{t(lang, 'mergeInfo', {
                        count: preview.thread.replies.filter(reply => !reply.deleted).length
                      })}</Text>
                      {renderBodyContent(formatThreadsMarkdownSummary([preview.thread], {
                        title: t(lang, 'mergePreview'), metaLine: issue.path, openLabel: t(lang, 'statusOpen'),
                        resolvedLabel: t(lang, 'statusResolved'), deletedReplyLabel: t(lang, 'deletedReplyNotice')
                      }), 'merge:' + preview.version)}
                      <Row gap="xs" wrap>
                        <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(mergePreviewAtom, null)}>
                          {t(lang, 'cancel')}
                        </Button>
                        <Button size="xs" tone="accent" disabled={busy}
                          onPress={() => void handleResolveConflict(issue.path, preview.version)}>
                          {t(lang, 'mergeConfirm')}
                        </Button>
                      </Row>
                    </Stack>
                  ) : (
                    <Button size="xs" variant="outline" tone="accent" disabled={busy}
                      onPress={() => void handleResolveConflict(issue.path)}>
                      {t(lang, 'mergePreview')}
                    </Button>
                  )
                ) : null}
              </Row>
            ))}
            {issues.controls}
          </Stack>
        </Collapsible>
      ) : null}

      <Row gap="xs" wrap align="center">
        {draftButton(snapshot, lang)}
        {comparisonButton(lang)}
        {aiButton(lang)}
      </Row>
      {renderDrafts(snapshot, lang, (threadId, replyId) => {
        if (!threadId) { set(activeTabAtom, 'files'); return }
        clearFilters()
        const index = snapshot.threads.findIndex(th => th.id === threadId)
        const offset = replyId ? replyPage(snapshot.threads[index], lang).flat.findIndex(r => r.reply.id === replyId) : 0
        set(pageAtom, { threads: Math.floor(index / THREADS_PER_PAGE), ['replies:' + threadId]: Math.floor(offset / REPLIES_PER_PAGE) })
        set(activeTabAtom, 'threads')
      })}
      {renderComparison(snapshot, lang, () => set(activeTabAtom, 'threads'))}
      {renderAI(filteredThreads, lang, refreshSnapshot)}
      {migrationPlan(lang, refreshSnapshot)}
      {migrationResult(lang)}
      {missingFiles.length > 0 ? (
        <Collapsible title={t(lang, 'missingFilesTitle', { count: missingFiles.length })} defaultOpen>
          <Stack gap="sm">
            {snapshot.scanTruncated && activeTab !== 'files' ? renderDocumentSearch(lang) : null}
            {missing.items.map(path => (
              <Stack key={path} gap="xs">{renderMigration(path, snapshot, lang)}</Stack>
            ))}
            {missing.controls}
          </Stack>
        </Collapsible>
      ) : null}

      {activeTab === 'threads' ? hiddenDraft(snapshot, threadPage.items, lang) : null}
      <Tabs
        label={t(lang, 'appTitle')}
        value={activeTab}
        onChange={(val) => set(activeTabAtom, val === 'files' || val === 'git' ? val : 'threads')}
      >
        <Tab
          value="threads"
          label={`${t(lang, 'threadsTab')} (${snapshot.counts.total})`}
          icon="file-text"
        >
          {activeTab === 'threads' ? <Stack gap="sm">
            {inboxBar(view, lang)}
            <Box direction="row" align="center" gap="xs">
              <Box grow minWidth={0}>
                <Input
                  label={t(lang, 'searchPlaceholder')}
                  labelHidden
                  type="search"
                  value={searchQuery}
                  placeholder={t(lang, 'searchPlaceholder')}
                  onChange={(val) => {
                    set(pageAtom, {})
                    set(searchQueryAtom, val)
                  }}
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
                    onChange={(val) => {
                      resetThreadPage()
                      set(statusFilterAtom, val === 'open' || val === 'resolved' ? val : 'all')
                    }}
                  />
                  {renderChoice('author', t(lang, 'filterAuthor'), snapshot.authors, authorFilter,
                    { value: ALL_FILTER, label: t(lang, 'allAuthors') },
                    (val) => { resetThreadPage(); set(authorFilterAtom, val) }, lang)}
                </Row>

                {fileValues.length || fileFilter !== ALL_FILTER
                  ? renderChoice('file', t(lang, 'filterFile'), fileValues, fileFilter,
                    { value: ALL_FILTER, label: t(lang, 'allFiles') },
                    (val) => { resetThreadPage(); set(fileFilterAtom, val) }, lang)
                  : null}

                {locationFilter(lang)}
                {proposalFilter(lang)}
                {inboxFilters(view, snapshot, lang)}
                {uncommittedCount > 0 || onlyUncommitted ? (
                  <Checkbox
                    label={t(lang, 'onlyUncommitted')}
                    checked={onlyUncommitted}
                    onChange={(checked) => { resetThreadPage(); set(onlyUncommittedAtom, checked) }}
                  />
                ) : null}
              </Stack>
            ) : null}

            {filteredThreads.length ? sharePreview(snapshot, filteredThreads, lang, [
              reviewed.label, proposalFilterLabel(lang), ...view.filters,
              statusFilter !== 'all' ? formatStatusLabel(lang, statusFilter) : '',
              fileFilter !== ALL_FILTER ? fileFilter : '', authorFilter !== ALL_FILTER ? authorFilter : '',
              searchQuery, onlyUncommitted ? t(lang, 'onlyUncommitted') : '',
              read(locationFilterAtom) === 'all' ? '' : locationLabels(lang)[read(locationFilterAtom)]
            ]) : null}
            {hasFilters || threadPage.controls ? (
              <Text size="xs" muted>{t(lang, 'exportRange', { count: filteredThreads.length })}</Text>
            ) : null}
            {hasFilters ? (
              <Row justify="end">
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={clearFilters}
                >
                  {t(lang, 'clearFilters')}
                </Button>
              </Row>
            ) : null}

            {snapshot.threads.length === 0 ? (
              <EmptyState
                icon="file-text"
                title={t(lang, 'emptyThreadsTitle')}
                description={t(lang, native?.enabled ? 'nativeEmpty' : 'emptyThreadsDesc')}
              />
            ) : filteredThreads.length === 0 ? (
              <EmptyState
                icon="search"
                title={t(lang, 'emptyFilteredTitle')}
                description={t(lang, 'emptyFilteredDesc')}
              />
            ) : (
              <Stack gap="sm">
                {threadPage.items.map((thread) =>
                  renderThreadCard(view, snapshot, thread, lang, gitStatusByThread[thread.id])
                )}
              </Stack>
            )}
            {threadPage.controls}
          </Stack> : null}
        </Tab>

        <Tab
          value="files"
          label={`${t(lang, 'markdownFilesTab')} (${snapshot.markdownFiles.length})`}
          icon="book"
        >
          {activeTab === 'files' ? <Stack gap="sm">
            {newThreadFile ? (
              <Card title={`${t(lang, 'newThreadOnFile')}: ${newThreadFile}`}>
                <Stack gap="xs">
                  {retargetDraft(snapshot, lang)}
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
                    maxLength={16384}
                    value={newThreadBody}
                    placeholder={t(lang, 'newNotePlaceholder', { dir: snapshot.storageDir })}
                    onChange={(val) => set(newThreadBodyAtom, val)}
                    onSubmit={() => void handleCreateQuickThread()}
                  />
                  {saveLocal('new', snapshot, lang)}
                  <Row gap="xs" justify="end">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onPress={() => { set(newThreadFileAtom, null); set(newSavedAtom, null) }}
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

            {renderDocumentSearch(lang)}
            {documents.files.length === 0 ? (
              <EmptyState
                icon="file"
                title={t(lang, 'noMarkdownFiles')}
              />
            ) : (
              <Stack gap="xs">
                {filePage.items.map((file) => (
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
                            if (newThreadFile && (newThreadBody.trim() || newThreadQuote.trim())) {
                              set(errorAtom, t(lang, 'finishNote'))
                              return
                            }
                            set(newSavedAtom, null)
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
                {filePage.controls}
                {snapshot.scanTruncated && documents.files === snapshot.markdownFiles ? (
                  <Text size="xs" muted>
                    {t(lang, 'scanTruncatedHint', { count: snapshot.markdownFiles.length })}
                  </Text>
                ) : null}
              </Stack>
            )}
          </Stack> : null}
        </Tab>
        <Tab value="git" label={t(lang, 'gitTab')}>
          {activeTab === 'git' ? renderGit(snapshot, lang) : null}
        </Tab>
      </Tabs>
    </Stack>
  )
}
