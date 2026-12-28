import { createAnchorLocator } from '../src/anchor'
import { anchorForSelection, collectTextSegments, type TextSegment } from './text-map'
import { formatLineLabel, t } from '../src/i18n'
import '../src/protocol'
import { createNoteMargin } from './margin'
import { renderNoteCard, type DeleteTarget } from './note-card'
import { icon } from './icons'
import { filterThreads } from '../src/thread-model'
import type {
  AnchorMatchResult,
  ResolvedDocumentResult,
  ResolvedLanguage,
  ReviewThread,
  TextAnchor,
  ThreadReadIssue,
  ThreadStatus
} from '../src/types'
import { escapeHtml, renderMarkdownToHtml } from './markdown'

interface EditorState {
  workspaceId: string | null
  issues: ThreadReadIssue[]
  markdownText: string
  sha256: string
  matchedPath: string | null
  preferredPath: string | null
  candidates: string[]
  storageDir: string
  authorName: string
  headCommit: string | null
  language: ResolvedLanguage
  showResolvedInEditor: boolean
  drawerOpen: boolean
  statusFilter: 'all' | ThreadStatus
  authorFilter: string
  searchQuery: string
  threads: ReviewThread[]
  activeThreadId: string | null
  pendingAnchor: TextAnchor | null
  replyTarget: { threadId: string; parentId: string | null; parentAuthor: string } | null
  editingThreadId: string | null
  editingReply: { threadId: string; replyId: string } | null
  collapsedReplies: Set<string>
  expandedHistoryIds: Set<string>
}

const state: EditorState = {
  workspaceId: null,
  issues: [],
  markdownText: '',
  sha256: '',
  matchedPath: null,
  preferredPath: null,
  candidates: [],
  storageDir: '.orca-reviews',
  authorName: '',
  headCommit: null,
  language: 'zh-CN',
  showResolvedInEditor: true,
  drawerOpen: true,
  statusFilter: 'all',
  authorFilter: '',
  searchQuery: '',
  threads: [],
  activeThreadId: null,
  pendingAnchor: null,
  replyTarget: null,
  editingThreadId: null,
  editingReply: null,
  collapsedReplies: new Set(),
  expandedHistoryIds: new Set()
}

const el = {
  issueBanner: document.getElementById('issue-banner') as HTMLDetailsElement,
  issueSummary: document.getElementById('issue-summary') as HTMLElement,
  issueList: document.getElementById('issue-list') as HTMLElement,
  filePill: document.getElementById('file-pill') as HTMLSpanElement,
  summaryPill: document.getElementById('summary-pill') as HTMLSpanElement,
  filters: document.getElementById('filters') as HTMLElement,
  btnFilters: document.getElementById('btn-filters') as HTMLButtonElement,
  btnReset: document.getElementById('btn-reset') as HTMLButtonElement,
  btnToggleResolved: document.getElementById('btn-toggle-resolved') as HTMLButtonElement,
  btnRefresh: document.getElementById('btn-refresh') as HTMLButtonElement,
  btnToggleDrawer: document.getElementById('btn-toggle-drawer') as HTMLButtonElement,
  bindingBanner: document.getElementById('binding-banner') as HTMLDivElement,
  bindingMessage: document.getElementById('binding-message') as HTMLSpanElement,
  bindingSelect: document.getElementById('binding-select') as HTMLSelectElement,
  docPane: document.getElementById('doc-pane') as HTMLElement,
  docHintSelect: document.getElementById('doc-hint-select') as HTMLSpanElement,
  docHintStorage: document.getElementById('doc-hint-storage') as HTMLSpanElement,
  markdownBody: document.getElementById('markdown-body') as HTMLElement,
  notesDrawer: document.getElementById('notes-drawer') as HTMLElement,
  statusTabs: document.getElementById('status-tabs') as HTMLDivElement,
  authorFilter: document.getElementById('author-filter') as HTMLSelectElement,
  searchInput: document.getElementById('search-input') as HTMLInputElement,
  composerCard: document.getElementById('composer-card') as HTMLDivElement,
  composerTitle: document.getElementById('composer-title') as HTMLElement,
  composerLineBadge: document.getElementById('composer-line-badge') as HTMLSpanElement,
  composerQuote: document.getElementById('composer-quote') as HTMLDivElement,
  composerTextarea: document.getElementById('composer-textarea') as HTMLTextAreaElement,
  btnComposerCancel: document.getElementById('btn-composer-cancel') as HTMLButtonElement,
  btnComposerSubmit: document.getElementById('btn-composer-submit') as HTMLButtonElement,
  threadsContainer: document.getElementById('threads-container') as HTMLDivElement,
  selectionPopover: document.getElementById('selection-popover') as HTMLDivElement,
  btnAnnotateSelection: document.getElementById('btn-annotate-selection') as HTMLButtonElement,
  errorToast: document.getElementById('error-toast') as HTMLDivElement
}

const margin = createNoteMargin(el.markdownBody, el.notesDrawer, el.composerCard)
let selectionRange: Range | null = null
let pendingSelectionAnchor: TextAnchor | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let savingNote = false

function showError(message: string): void {
  el.errorToast.textContent = message
  el.errorToast.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.errorToast.classList.add('hidden')
  }, 3500)
}

async function computeSha256(text: string): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const data = new TextEncoder().encode(text)
    const digest = await crypto.subtle.digest('SHA-256', data)
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  }
  return ''
}

function wrapTextRange(
  segments: TextSegment[],
  startOffset: number,
  endOffset: number,
  thread: ReviewThread,
  isActive: boolean
): void {
  let lo = 0
  let hi = segments.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].start < endOffset) lo = mid + 1
    else hi = mid
  }
  for (let i = lo - 1; i >= 0 && segments[i].end > startOffset; i--) {
    const seg = segments[i]
    const localStart = Math.max(0, startOffset - seg.start)
    const localEnd = Math.min(seg.node.length, endOffset - seg.start)
    if (localEnd <= localStart) continue

    const targetNode = seg.node
    if (!targetNode.parentNode) continue

    let middle = targetNode
    if (localEnd < middle.length) {
      middle.splitText(localEnd)
    }
    if (localStart > 0) {
      middle = middle.splitText(localStart)
    }

    const mark = document.createElement('mark')
    mark.className = `rn-hl ${thread.status === 'resolved' ? 'rn-hl-resolved' : 'rn-hl-open'}${isActive ? ' active' : ''}`
    mark.dataset.threadId = thread.id
    mark.title = `${thread.author.name}: ${thread.body.slice(0, 80)}`
    middle.parentNode?.insertBefore(mark, middle)
    mark.appendChild(middle)
  }
}

let renderedMarkdown: string | null = null
let highlightKey = ''
const locations = new Map<string, AnchorMatchResult>()

function renderDocumentAndHighlights(): void {
  const visible = state.threads.filter((th) => state.showResolvedInEditor || th.status === 'open')
  const nextKey = JSON.stringify(visible.map((th) =>
    [th.id, th.status, th.author.name, th.body.slice(0, 80), th.anchor]))
  if (renderedMarkdown === state.markdownText && nextKey === highlightKey) return
  if (renderedMarkdown !== state.markdownText) {
    el.markdownBody.innerHTML = renderMarkdownToHtml(state.markdownText)
    renderedMarkdown = state.markdownText
  } else {
    // Keep paragraph nodes, scroll position, and links when annotations change.
    el.markdownBody.querySelectorAll('mark.rn-hl').forEach((mark) => mark.replaceWith(...Array.from(mark.childNodes)))
    el.markdownBody.normalize()
  }
  highlightKey = nextKey
  locations.clear()
  const { fullText, segments } = collectTextSegments(el.markdownBody)
  const locate = createAnchorLocator(fullText)
  const matches: { thread: ReviewThread; startOffset: number; endOffset: number }[] = []
  for (const thread of visible) {
    const loc = locate(thread.anchor)
    locations.set(thread.id, loc)
    if (loc.matched && loc.endOffset > loc.startOffset && loc.confidence !== 'line-fallback') {
      matches.push({ thread, startOffset: loc.startOffset, endOffset: loc.endOffset })
    }
  }

  // Right-to-left splits leave the original node at the unwrapped prefix.
  matches.sort((a, b) => b.startOffset - a.startOffset)
  let prevStart = Number.POSITIVE_INFINITY
  for (const m of matches) {
    if (m.endOffset > prevStart) continue
    wrapTextRange(segments, m.startOffset, m.endOffset, m.thread, m.thread.id === state.activeThreadId)
    prevStart = m.startOffset
  }
  margin.indexDocument()
}

function hasFilters(): boolean {
  return Boolean(state.searchQuery.trim() || state.authorFilter || state.statusFilter !== 'all')
}

function resetFilters(): void {
  state.authorFilter = ''
  state.searchQuery = ''
  state.statusFilter = 'all'
  el.searchInput.value = ''
}

function labelButton(button: HTMLButtonElement, title: string, html: string): void {
  button.title = title
  button.setAttribute('aria-label', title)
  button.innerHTML = html
}

function updateDrawer(): void {
  const lang = state.language
  const count = state.threads.filter((thread) => state.showResolvedInEditor || thread.status === 'open').length
  const visible = state.drawerOpen && Boolean(count || state.pendingAnchor || hasFilters())
  el.notesDrawer.classList.toggle('collapsed', !visible)
  el.btnToggleDrawer.disabled = !count && !state.pendingAnchor && !hasFilters()
  el.btnToggleDrawer.setAttribute('aria-expanded', String(visible))
  const matched = el.threadsContainer.querySelectorAll('[data-thread-card]').length
  const total = hasFilters() ? `${matched}/${count}` : String(count)
  labelButton(el.btnToggleDrawer, t(lang, visible ? 'closeDrawer' : 'openDrawer'), icon('note') + total)
  el.btnToggleDrawer.title += ' · ' + el.summaryPill.textContent
  el.btnFilters.classList.toggle('filtered', hasFilters() || !state.showResolvedInEditor)
  el.btnFilters.setAttribute('aria-expanded', String(!el.filters.hidden))
  el.btnReset.hidden = !hasFilters()
  el.docHintSelect.hidden = count > 0
}

function updateComposerButton(): void {
  el.btnComposerSubmit.disabled = savingNote || !el.composerTextarea.value.trim()
}

function updateStaticLabels(): void {
  const lang = state.language
  el.issueBanner.hidden = !state.issues.length
  el.issueSummary.textContent = t(lang, 'issueTitle', { count: state.issues.length })
  el.issueList.textContent = state.issues.map((issue) => issue.path + ' · ' + t(lang, issue.reason)).join('\n')
  document.documentElement.lang = lang
  const path = state.matchedPath ?? 'Markdown'
  el.filePill.innerHTML = icon('file') + '<span>' + escapeHtml(path) + '</span>'
  el.filePill.title = [path, t(lang, 'authorLabel', { author: state.authorName }),
    t(lang, 'storageHint', { dir: state.storageDir })].join('\n')
  const openCount = state.threads.filter((item) => item.status === 'open').length
  const resolvedCount = state.threads.length - openCount
  const replyCount = state.threads.reduce(
    (acc, item) => acc + item.replies.filter((r) => !r.deleted).length,
    0
  )
  el.summaryPill.textContent = t(lang, 'threadCountSummary', {
    open: openCount,
    resolved: resolvedCount,
    replies: replyCount
  })
  labelButton(el.btnFilters, t(lang, 'filters'), icon('filter'))
  labelButton(el.btnRefresh, t(lang, 'refresh'), icon('refresh'))
  el.btnToggleResolved.textContent = t(lang, state.showResolvedInEditor ? 'hideResolved' : 'showResolved')
  el.btnReset.textContent = t(lang, 'clearFilters')
  el.filters.setAttribute('aria-label', t(lang, 'filters'))
  el.statusTabs.setAttribute('aria-label', t(lang, 'filterStatus'))
  el.authorFilter.setAttribute('aria-label', t(lang, 'filterAuthor'))
  el.bindingSelect.setAttribute('aria-label', t(lang, 'bindFileSelect'))
  el.notesDrawer.setAttribute('aria-label', t(lang, 'allAnnotations'))
  el.markdownBody.setAttribute('aria-label', path)
  el.docHintSelect.textContent = t(lang, 'selectTextToAnnotate')
  el.docHintStorage.textContent = t(lang, 'storageHint', { dir: state.storageDir })
  el.searchInput.placeholder = t(lang, 'searchPlaceholder')
  el.searchInput.setAttribute('aria-label', el.searchInput.placeholder)
  el.btnAnnotateSelection.innerHTML = icon('add') + t(lang, 'annotateSelection')
  el.composerTitle.textContent = t(lang, 'newNoteTitle')
  el.composerTextarea.placeholder = t(lang, 'writeNote')
  el.btnComposerCancel.textContent = t(lang, 'cancel')
  el.btnComposerSubmit.innerHTML = t(lang, 'submitNote') + icon('enter')
  el.btnComposerSubmit.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter')
  updateComposerButton()

  const tabs = el.statusTabs.querySelectorAll<HTMLButtonElement>('.filter-tab')
  tabs.forEach((btn) => {
    const status = btn.dataset.status
    if (status === 'all') btn.textContent = t(lang, 'statusAll')
    else if (status === 'open') btn.textContent = `${t(lang, 'statusOpen')} (${openCount})`
    else if (status === 'resolved') btn.textContent = `${t(lang, 'statusResolved')} (${resolvedCount})`
    btn.setAttribute('aria-pressed', String(status === state.statusFilter))
  })

  // Author filter dropdown
  const authors = Array.from(
    new Set(
      state.threads.flatMap((th) => [
        th.author.name,
        ...th.replies.filter((r) => !r.deleted).map((r) => r.author.name)
      ])
    )
  ).sort((a, b) => a.localeCompare(b))
  el.authorFilter.innerHTML = `<option value="">${escapeHtml(t(lang, 'allAuthors'))}</option>${authors
    .map(
      (a) =>
        `<option value="${escapeHtml(a)}"${a === state.authorFilter ? ' selected' : ''}>${escapeHtml(a)}</option>`
    )
    .join('')}`

  // Unmatched path binding banner
  if (!state.matchedPath && state.candidates.length > 0) {
    el.bindingBanner.classList.remove('hidden')
    el.bindingMessage.textContent = t(lang, 'unmatchedFileWarning')
    el.bindingSelect.innerHTML = `<option value="">${escapeHtml(t(lang, 'bindFileSelect'))}</option>${state.candidates
      .map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`)
      .join('')}`
  } else {
    el.bindingBanner.classList.add('hidden')
  }
}

function renderComposer(): void {
  if (!state.pendingAnchor) {
    el.composerCard.classList.add('hidden')
    return
  }
  el.composerCard.classList.remove('hidden')
  el.composerLineBadge.textContent = formatLineLabel(
    state.language,
    state.pendingAnchor.startLine,
    state.pendingAnchor.endLine
  )
  el.composerCard.dataset.line = String(state.pendingAnchor.startLine)
  el.composerQuote.title = el.composerQuote.textContent = state.pendingAnchor.exact
}

// Drafts live outside the rendered cards. A refresh, filter, or another reply can
// temporarily remove the textarea without losing what the reviewer has typed.
const drafts = new Map<string, string>()
let pendingDelete: DeleteTarget | null = null

function activeDraftKey(): string | null {
  if (state.replyTarget) return JSON.stringify(['reply', state.replyTarget.threadId, state.replyTarget.parentId])
  if (state.editingReply) return JSON.stringify(['edit', state.editingReply.threadId, state.editingReply.replyId])
  if (state.editingThreadId) return JSON.stringify(['edit', state.editingThreadId])
  return null
}

el.threadsContainer.addEventListener('input', (event) => {
  const input = event.target
  if (input instanceof HTMLTextAreaElement && input.dataset.draftKey) {
    drafts.set(input.dataset.draftKey, input.value)
    updateFormButton(input)
  }
})

function updateFormButton(input: HTMLTextAreaElement): void {
  const button = input.nextElementSibling?.querySelector<HTMLButtonElement>('.btn-primary')
  if (button) button.disabled = !input.value.trim() || input.value.trim() === input.defaultValue.trim()
}

function renderThreadsList(focusInput = false): void {
  const lang = state.language
  const old = el.threadsContainer.querySelector<HTMLTextAreaElement>('textarea')
  const key = activeDraftKey()
  if (old && key && old.dataset.draftKey === key && old.value !== old.defaultValue) {
    drafts.set(key, old.value)
  }
  const restore = old && old === document.activeElement && old.dataset.draftKey === key
  const cursor = restore ? [old.selectionStart, old.selectionEnd] : null
  const available = state.threads.filter((th) => state.showResolvedInEditor || th.status === 'open')
  const filtered = filterThreads(available, {
    status: state.statusFilter,
    author: state.authorFilter || undefined,
    query: state.searchQuery || undefined
  })
  // Reading and tab order follow the relocated quotes, not the last person to reply.
  filtered.sort((a, b) => {
    const first = locations.get(a.id)
    const second = locations.get(b.id)
    return (first?.startLine ?? a.anchor.startLine) - (second?.startLine ?? b.anchor.startLine) ||
      (first?.startOffset ?? 0) - (second?.startOffset ?? 0) ||
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  })

  if (pendingDelete && !state.threads.some((th) =>
    th.id === pendingDelete?.threadId && th.updatedAt === pendingDelete.version)) pendingDelete = null
  if (!filtered.length) {
    const message = t(lang, 'emptyFilteredTitle')
    el.threadsContainer.innerHTML = hasFilters() && !state.pendingAnchor
      ? `<div class="empty-box" role="status">${escapeHtml(message)}</div>` : ''
  } else {
    el.threadsContainer.innerHTML = filtered.map((thread) => renderNoteCard(thread, {
      language: lang,
      active: thread.id === state.activeThreadId,
      location: locations.get(thread.id),
      showHistory: state.expandedHistoryIds.has(thread.id),
      showReplies: !state.collapsedReplies.has(thread.id),
      replyingTo: state.replyTarget?.threadId === thread.id ? state.replyTarget.parentAuthor : undefined,
      editMain: state.editingThreadId === thread.id,
      editReplyId: state.editingReply?.threadId === thread.id ? state.editingReply.replyId : undefined,
      pendingDelete
    })).join('')
  }

  updateDrawer()
  margin.refresh()
  const input = el.threadsContainer.querySelector<HTMLTextAreaElement>('textarea')
  if (input && key) {
    input.dataset.draftKey = key
    input.value = drafts.get(key) ?? input.value
    updateFormButton(input)
    if (cursor) {
      input.focus({ preventScroll: true })
      input.setSelectionRange(cursor[0], cursor[1])
    } else if (focusInput) {
      input.focus()
    }
  }
}

function renderAll(): void {
  updateStaticLabels()
  renderComposer()
  renderThreadsList()
}

function reveal(target: HTMLElement | null | undefined, block: ScrollLogicalPosition = 'nearest'): void {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  target?.scrollIntoView({ behavior: reduceMotion ? 'instant' : 'smooth', block })
}

function focusThread(threadId: string, scrollHighlight = true, scrollCard = true): void {
  const thread = state.threads.find((item) => item.id === threadId)
  if (!thread) return
  state.activeThreadId = threadId
  state.drawerOpen = true
  const selector = `[data-thread-card="${CSS.escape(threadId)}"]`
  if (!el.threadsContainer.querySelector(selector)) {
    if (thread.status === 'resolved') state.showResolvedInEditor = true
    resetFilters()
    renderDocumentAndHighlights()
    renderAll()
  } else {
    updateDrawer()
  }
  el.markdownBody.querySelectorAll<HTMLElement>('mark.rn-hl').forEach((mark) => {
    mark.classList.toggle('active', mark.dataset.threadId === threadId)
  })
  el.threadsContainer.querySelectorAll<HTMLElement>('[data-thread-card]').forEach((card) => {
    card.classList.toggle('active', card.dataset.threadCard === threadId)
  })
  margin.positionCards()
  keepViewState()
  // At desktop widths there is one shared scrollbar. Don't start competing scrolls.
  const location = locations.get(threadId)
  const anchor = location?.matched ? margin.target(threadId, location.startLine) : undefined
  const card = el.threadsContainer.querySelector<HTMLElement>(selector)
  if (scrollHighlight && anchor && (!scrollCard || margin.narrow.matches)) reveal(anchor, 'center')
  if (scrollCard) reveal(card)
}

let resolutionId = 0
let documentId = 0
let boundPath: string | null = null
let configuredShowResolved: boolean | undefined

function workspaceTarget() {
  if (!state.workspaceId || !state.matchedPath) throw new Error(t(state.language, 'workspaceChanged'))
  return { workspaceId: state.workspaceId, storageDir: state.storageDir }
}

function resetBinding(): void {
  hideSelectionPopover()
  state.preferredPath = null
  boundPath = null
  highlightKey = ''
  state.pendingAnchor = null
  state.replyTarget = null
  state.editingThreadId = null
  state.editingReply = null
  state.activeThreadId = null
  state.expandedHistoryIds.clear()
  state.collapsedReplies.clear()
  resetFilters()
  el.filters.hidden = true
  margin.setSelection(null)
  CSS.highlights?.delete('review-selection')
  el.composerTextarea.value = ''
  pendingDelete = null
  drafts.clear()
  configuredShowResolved = undefined
}

async function resolveFromWorker(): Promise<void> {
  const id = ++resolutionId
  try {
    // The same tab can have identical Markdown in several files. Keep its established
    // binding during note refreshes, including when a panel-open hint has expired.
    const preferredPath = state.preferredPath ?? boundPath
    const res: ResolvedDocumentResult = await orca.plugin.request('notes.resolveDocument', {
      text: state.sha256 ? '' : state.markdownText,
      sha256: state.sha256,
      locale: orca.locale,
      ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
      ...(preferredPath ? { preferredPath } : {})
    })
    if (id !== resolutionId) return
    if (state.workspaceId !== res.workspaceId || state.storageDir !== res.storageDir ||
        (boundPath && res.matchedPath && boundPath !== res.matchedPath)) {
      resetBinding()
    }
    state.workspaceId = res.workspaceId
    state.issues = res.issues ?? []
    if (res.matchedPath) boundPath = res.matchedPath
    state.matchedPath = res.matchedPath
    state.candidates = res.candidates
    state.storageDir = res.storageDir
    state.authorName = res.currentAuthor.name
    state.headCommit = res.headCommit
    state.language = res.language
    if (configuredShowResolved !== res.showResolvedInEditor) {
      configuredShowResolved = state.showResolvedInEditor = res.showResolvedInEditor
    }
    state.threads = res.threads
    renderDocumentAndHighlights()
    renderAll()
    if (res.focusThreadId) focusThread(res.focusThreadId)
  } catch (err) {
    if (id === resolutionId) showError(err instanceof Error ? err.message : String(err))
  }
}

function hideSelectionPopover(): void {
  el.selectionPopover.classList.add('hidden')
  pendingSelectionAnchor = null
  selectionRange = null
}

function handleDocumentSelection(): void {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideSelectionPopover()
    return
  }
  const range = sel.getRangeAt(0)
  if (!el.markdownBody.contains(range.commonAncestorContainer)) {
    hideSelectionPopover()
    return
  }
  pendingSelectionAnchor = anchorForSelection(el.markdownBody, range, state.headCommit ?? undefined)
  if (!pendingSelectionAnchor) {
    hideSelectionPopover()
    return
  }

  selectionRange = range.cloneRange()
  const rect = range.getBoundingClientRect()
  el.selectionPopover.classList.remove('hidden')
  const { width, height } = el.selectionPopover.getBoundingClientRect()
  const top = rect.top > height + 8 ? rect.top - height - 6 : rect.bottom + 6
  const left = rect.left + (rect.width - width) / 2
  el.selectionPopover.style.top = Math.max(4, Math.min(window.innerHeight - height - 4, top)) + 'px'
  el.selectionPopover.style.left = Math.max(4, Math.min(window.innerWidth - width - 4, left)) + 'px'
}

function clearComposer(): void {
  state.pendingAnchor = null
  el.composerTextarea.value = ''
  margin.setSelection(null)
  CSS.highlights?.delete('review-selection')
  renderComposer()
  updateDrawer()
  margin.positionCards()
}

function keepViewState(): void {
  if (orca.document && 'setViewState' in orca.document) {
    const scroller = margin.narrow.matches ? el.markdownBody : el.docPane
    try {
      orca.document.setViewState({ scrollTop: Math.round(scroller.scrollTop), drawerOpen: state.drawerOpen })
    } catch {
      // View state is optional on older hosts.
    }
  }
}

// --- Event bindings ---

el.markdownBody.addEventListener('mouseup', () => {
  setTimeout(handleDocumentSelection, 0)
})

el.markdownBody.addEventListener('keyup', (ev) => {
  if (ev.shiftKey && ev.key.startsWith('Arrow')) handleDocumentSelection()
})

el.markdownBody.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>('mark.rn-hl')
  if (target?.dataset.threadId && window.getSelection()?.isCollapsed) {
    ev.preventDefault()
    focusThread(target.dataset.threadId, false, true)
  }
})

el.markdownBody.addEventListener('keydown', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('mark.rn-hl')
  if (target?.dataset.threadId && !ev.shiftKey && (ev.key === 'Enter' || ev.key === ' ')) {
    ev.preventDefault()
    focusThread(target.dataset.threadId, false, true)
    el.threadsContainer.querySelector<HTMLElement>('.thread-card.active')?.focus({ preventScroll: true })
  }
})

for (const scroller of [el.docPane, el.markdownBody]) {
  scroller.addEventListener('scroll', () => {
    hideSelectionPopover()
    keepViewState()
  }, { passive: true })
}

document.addEventListener('pointerdown', (ev) => {
  if (!el.selectionPopover.contains(ev.target as Node)) hideSelectionPopover()
})
el.btnAnnotateSelection.addEventListener('mousedown', (ev) => ev.preventDefault())
el.btnAnnotateSelection.addEventListener('blur', hideSelectionPopover)
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Tab' && !ev.shiftKey && !el.selectionPopover.classList.contains('hidden') &&
      (document.activeElement === document.body || el.markdownBody.contains(document.activeElement))) {
    ev.preventDefault()
    el.btnAnnotateSelection.focus({ preventScroll: true })
    return
  }
  if (ev.key !== 'Escape' || ev.isComposing) return
  if (!el.selectionPopover.classList.contains('hidden')) hideSelectionPopover()
  else if (pendingDelete && el.threadsContainer.contains(ev.target as Node)) {
    el.threadsContainer.querySelector<HTMLButtonElement>('[data-action="cancel-delete"]')?.click()
  }
})

el.btnAnnotateSelection.addEventListener('click', () => {
  if (!pendingSelectionAnchor) return
  if (!state.matchedPath) {
    showError(t(state.language, 'unmatchedFileWarning'))
    return
  }
  if (state.pendingAnchor && el.composerTextarea.value.trim()) {
    state.drawerOpen = true
    hideSelectionPopover()
    updateDrawer()
    margin.positionCards()
    el.composerTextarea.focus()
    showError(t(state.language, 'finishNote'))
    return
  }
  state.pendingAnchor = pendingSelectionAnchor
  state.drawerOpen = true
  margin.setSelection(selectionRange)
  if (selectionRange && CSS.highlights) CSS.highlights.set('review-selection', new Highlight(selectionRange))
  hideSelectionPopover()
  window.getSelection()?.removeAllRanges()
  renderAll()
  keepViewState()
  reveal(el.composerCard)
  el.composerTextarea.focus()
})

el.btnComposerCancel.addEventListener('click', clearComposer)
el.composerTextarea.addEventListener('input', updateComposerButton)

async function submitNewThread(): Promise<void> {
  if (!state.pendingAnchor || !state.matchedPath || el.btnComposerSubmit.disabled) return
  const body = el.composerTextarea.value.trim()
  if (!body) return
  savingNote = true
  updateComposerButton()
  try {
    const anchor = state.pendingAnchor
    const res = await orca.plugin.request('notes.createThread', {
      ...workspaceTarget(),
      filePath: state.matchedPath,
      anchor,
      body
    })
    if (state.pendingAnchor !== anchor) return
    if (el.composerTextarea.value.trim() === body) clearComposer()
    await resolveFromWorker()
    focusThread(res.thread.id, true, true)
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err))
  } finally {
    savingNote = false
    updateComposerButton()
  }
}

el.btnComposerSubmit.addEventListener('click', () => {
  void submitNewThread()
})

el.composerTextarea.addEventListener('keydown', (ev) => {
  if (ev.isComposing) return
  if (ev.key === 'Escape') clearComposer()
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
    ev.preventDefault()
    void submitNewThread()
  }
})

el.btnRefresh.addEventListener('click', () => {
  void resolveFromWorker()
})

el.btnToggleDrawer.addEventListener('click', () => {
  state.drawerOpen = !state.drawerOpen
  updateDrawer()
  margin.positionCards()
  keepViewState()
})

el.btnFilters.addEventListener('click', () => {
  el.filters.hidden = !el.filters.hidden
  updateDrawer()
  if (!el.filters.hidden) el.searchInput.focus()
})

el.btnReset.addEventListener('click', () => {
  resetFilters()
  renderAll()
  el.searchInput.focus()
})

el.filters.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !ev.isComposing) {
    el.filters.hidden = true
    updateDrawer()
    el.btnFilters.focus()
  }
})

el.btnToggleResolved.addEventListener('click', () => {
  state.showResolvedInEditor = !state.showResolvedInEditor
  if (!state.showResolvedInEditor && state.statusFilter === 'resolved') state.statusFilter = 'all'
  renderDocumentAndHighlights()
  renderAll()
})

el.bindingSelect.addEventListener('change', () => {
  const chosen = el.bindingSelect.value
  if (chosen) {
    state.preferredPath = chosen
    void resolveFromWorker()
  }
})

function showFilterResults(): void {
  state.drawerOpen = true
  renderAll()
  // A quote can be many pages below the toolbar. Bring its note into view
  // without stealing focus from the search box.
  if (hasFilters()) reveal(el.threadsContainer.querySelector<HTMLElement>('[data-thread-card], .empty-box'))
}

el.statusTabs.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('.filter-tab')
  const next = btn?.dataset.status
  if (next === 'all' || next === 'open' || next === 'resolved') {
    state.statusFilter = next
    if (next === 'resolved' && !state.showResolvedInEditor) {
      state.showResolvedInEditor = true
      renderDocumentAndHighlights()
    }
    showFilterResults()
  }
})

el.authorFilter.addEventListener('change', () => {
  state.authorFilter = el.authorFilter.value
  showFilterResults()
})

el.searchInput.addEventListener('input', () => {
  state.searchQuery = el.searchInput.value
  showFilterResults()
})

el.threadsContainer.addEventListener('keydown', (ev) => {
  if (ev.isComposing || !(ev.target instanceof HTMLTextAreaElement)) return
  const actions = ev.target.nextElementSibling
  if (ev.key === 'Escape') {
    ev.preventDefault()
    actions?.querySelector<HTMLButtonElement>('button[data-action^="cancel-"]')?.click()
  } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault()
    actions?.querySelector<HTMLButtonElement>('.btn-primary')?.click()
  }
})

let savingCard = false
el.threadsContainer.addEventListener('click', async (ev) => {
  const target = ev.target as HTMLElement | null
  const btn = target?.closest<HTMLButtonElement>('button[data-action]')
  if (!btn) {
    const card = target?.closest<HTMLElement>('[data-thread-card]')
    if (card?.dataset.threadCard && card.dataset.threadCard !== state.activeThreadId &&
        !target?.closest('textarea') && window.getSelection()?.isCollapsed) {
      focusThread(card.dataset.threadCard, true, false)
    }
    return
  }

  const action = btn.dataset.action
  const threadId = btn.dataset.threadId ?? ''
  const replyId = btn.dataset.replyId ?? ''

  if (savingCard) return
  const key = activeDraftKey()
  if (action === 'locate') {
    focusThread(threadId, true, false)
    return
  }
  if (action === 'delete-thread' || action === 'delete-reply') {
    const thread = state.threads.find((th) => th.id === threadId)
    if (!thread) return
    pendingDelete = { threadId, replyId, version: thread.updatedAt }
    renderThreadsList()
    el.threadsContainer.querySelector<HTMLButtonElement>('[data-action="cancel-delete"]')?.focus()
    return
  }
  const confirmed = pendingDelete?.threadId === threadId && pendingDelete.replyId === replyId ? pendingDelete : null
  pendingDelete = null
  if (action === 'start-reply' || action === 'edit-thread' || action === 'edit-reply') {
    state.collapsedReplies.delete(threadId)
    state.replyTarget = action === 'start-reply'
      ? { threadId, parentId: btn.dataset.parentId || null, parentAuthor: btn.dataset.parentAuthor || '' }
      : null
    state.editingThreadId = action === 'edit-thread' ? threadId : null
    state.editingReply = action === 'edit-reply' ? { threadId, replyId } : null
    renderThreadsList(true)
    return
  }
  if (action === 'cancel-edit' || action === 'cancel-reply') {
    if (key) drafts.delete(key)
    state.replyTarget = null
    state.editingThreadId = null
    state.editingReply = null
    renderThreadsList()
    return
  }
  if (action === 'toggle-history' || action === 'toggle-replies' || action === 'cancel-delete') {
    if (action !== 'cancel-delete') {
      const ids = action === 'toggle-history' ? state.expandedHistoryIds : state.collapsedReplies
      if (ids.has(threadId)) ids.delete(threadId)
      else ids.add(threadId)
    }
    renderThreadsList()
    if (threadId) {
      el.threadsContainer.querySelector<HTMLButtonElement>(
        `[data-action="${action}"][data-thread-id="${CSS.escape(threadId)}"]`
      )?.focus({ preventScroll: true })
    }
    return
  }

  savingCard = true
  btn.disabled = true
  try {
    const scope = workspaceTarget()
    const target = { ...scope, threadId }
    if (action === 'submit-reply' || action === 'save-thread-edit' || action === 'save-reply-edit') {
      const input = el.threadsContainer.querySelector<HTMLTextAreaElement>('textarea')
      const body = input?.value.trim()
      if (!key || !body) return
      if (action === 'submit-reply') {
        await orca.plugin.request('notes.addReply', { ...target, parentId: state.replyTarget?.parentId ?? null, body })
      } else if (action === 'save-thread-edit') {
        await orca.plugin.request('notes.updateThread', { ...target, body })
      } else {
        await orca.plugin.request('notes.updateReply', { ...target, replyId, body })
      }
      if (key === activeDraftKey() && (!drafts.has(key) || drafts.get(key)?.trim() === body)) {
        drafts.delete(key)
        state.replyTarget = null
        state.editingThreadId = null
        state.editingReply = null
      }
    } else if (action === 'toggle-status') {
      const status = btn.dataset.nextStatus === 'resolved' ? 'resolved' : 'open'
      await orca.plugin.request('notes.setStatus', { ...target, status })
    } else if (action === 'confirm-delete' && confirmed) {
      if (replyId) {
        await orca.plugin.request('notes.deleteReply', { ...target, replyId, expectedUpdatedAt: confirmed.version })
      } else {
        await orca.plugin.request('notes.deleteThread', { ...target, expectedUpdatedAt: confirmed.version })
        if (state.activeThreadId === threadId) state.activeThreadId = null
      }
    } else {
      return
    }
    await resolveFromWorker()
    if (action === 'submit-reply' && scope.workspaceId === state.workspaceId) focusThread(threadId, false, true)
  } catch (err) {
    renderThreadsList()
    showError(err instanceof Error ? err.message : String(err))
  } finally {
    savingCard = false
    btn.disabled = false
  }
})

// --- Orca frame lifecycle ---

async function loadEditorDocument(text: string, isInitial: boolean): Promise<void> {
  const id = ++documentId
  ++resolutionId
  const digest = await computeSha256(text)
  if (id !== documentId) return
  state.markdownText = text
  state.sha256 = digest
  await resolveFromWorker()
  if (id !== documentId) return

  if (isInitial && !state.activeThreadId && orca.document && 'getViewState' in orca.document) {
    const saved = orca.document.getViewState() as { scrollTop?: number; drawerOpen?: boolean } | null
    if (saved && typeof saved === 'object') {
      if (typeof saved.drawerOpen === 'boolean') {
        state.drawerOpen = saved.drawerOpen
        renderAll()
      }
      if (typeof saved.scrollTop === 'number' && saved.scrollTop > 0) {
        const scroller = margin.narrow.matches ? el.markdownBody : el.docPane
        scroller.scrollTop = saved.scrollTop
      }
    }
  }
}

async function bootstrap(): Promise<void> {
  orca.on('theme', ({ colorScheme }) => {
    document.documentElement.classList.toggle('dark', colorScheme === 'dark')
    document.documentElement.classList.toggle('light', colorScheme === 'light')
  })

  orca.plugin.on('notes.changed', (ev) => {
    if (!ev.filePath || !state.matchedPath || ev.filePath === state.matchedPath) {
      void resolveFromWorker()
    }
  })

  orca.plugin.on('notes.focusThread', (ev) => {
    if (state.workspaceId === ev.workspaceId && state.matchedPath && ev.filePath === state.matchedPath) {
      focusThread(ev.threadId, true, true)
    }
  })

  if (orca.document) {
    let initialized = false
    orca.document.onDidChange((doc) => {
      if (doc.content.kind === 'text') {
        const first = !initialized
        initialized = true
        void loadEditorDocument(doc.content.text, first)
      }
    })
  }
}

void bootstrap()
