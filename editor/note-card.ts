import { formatLineLabel, formatStatusAction, formatStatusLabel, t, type MessageKey } from '../src/i18n'
import { buildReplyTree, flattenReplyTree } from '../src/thread-model'
import type { AnchorMatchResult, ResolvedLanguage, ReviewThread } from '../src/types'
import { icon, type IconName } from './icons'
import { escapeHtml as esc } from './markdown'

export interface DeleteTarget {
  threadId: string
  replyId: string
  version: string
}

interface CardOptions {
  language: ResolvedLanguage
  active: boolean
  location?: AnchorMatchResult
  showHistory: boolean
  showReplies: boolean
  replyingTo?: string
  editMain: boolean
  editReplyId?: string
  pendingDelete: DeleteTarget | null
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}

export function renderNoteCard(thread: ReviewThread, options: CardOptions): string {
  const { language: lang, pendingDelete, editMain } = options
  const id = esc(thread.id)
  const resolved = thread.status === 'resolved'
  const label = (key: MessageKey) => esc(t(lang, key))
  const status = esc(formatStatusLabel(lang, thread.status))
  const orphaned = options.location?.confidence === 'orphaned'
  const { startLine, endLine } = options.location ?? thread.anchor
  const line = esc(formatLineLabel(lang, startLine, endLine))
  const time = esc(formatTime(thread.createdAt))

  function tool(action: string, glyph: IconName, key: MessageKey, attrs = ''): string {
    return `<button class="icon-button" type="button" data-action="${action}" data-thread-id="${id}"
      aria-label="${label(key)}" title="${label(key)}" ${attrs}>${icon(glyph)}</button>`
  }

  function actions(author: string, replyId = ''): string {
    const rid = esc(replyId)
    const target = `data-reply-id="${rid}"`
    return `<div class="actions">
      ${tool('start-reply', 'reply', 'reply', `data-parent-id="${rid}" data-parent-author="${esc(author)}"`)}
      ${replyId ? '' : tool('toggle-status', resolved ? 'reopen' : 'check', resolved ? 'reopen' : 'resolve',
        `data-next-status="${resolved ? 'open' : 'resolved'}"`)}
      ${tool(replyId ? 'edit-reply' : 'edit-thread', 'edit', 'edit', target)}
      ${tool(replyId ? 'delete-reply' : 'delete-thread', 'trash', replyId ? 'deleteReply' : 'deleteThread', target)}
    </div>`
  }

  function confirmDelete(replyId = ''): string {
    if (!pendingDelete || pendingDelete.threadId !== thread.id ||
        pendingDelete.replyId !== replyId || pendingDelete.version !== thread.updatedAt) return ''
    return `<div class="delete-confirmation" role="group">
      <span role="alert">${label(replyId ? 'confirmDeleteReply' : 'confirmDeleteThread')}</span>
      <div class="form-actions">
        <button type="button" class="btn" data-action="cancel-delete">${label('cancel')}</button>
        <button type="button" class="btn btn-danger" data-action="confirm-delete" data-thread-id="${id}"
          data-reply-id="${esc(replyId)}">${label('confirmDelete')}</button>
      </div>
    </div>`
  }

  function form(kind: 'reply' | 'edit-thread' | 'edit-reply', text = '', replyId = ''): string {
    const reply = kind === 'reply'
    const save = reply ? 'submit-reply' : kind === 'edit-thread' ? 'save-thread-edit' : 'save-reply-edit'
    const name = reply ? esc(t(lang, 'replyTo', { author: options.replyingTo ?? '' })) : label('edit')
    return `${reply ? `<div class="reply-target-label" title="${name}">${name}</div>` : ''}
      <textarea class="textarea-input" data-${kind}-input="${esc(replyId || thread.id)}" rows="3"
        aria-label="${name}" placeholder="${label(reply ? 'replyPlaceholder' : 'writeNote')}">${esc(text)}</textarea>
      <div class="form-actions">
        <button class="btn" type="button" data-action="${reply ? 'cancel-reply' : 'cancel-edit'}">${label('cancel')}</button>
        <button class="btn btn-primary" type="button" data-action="${save}" data-thread-id="${id}"
          data-reply-id="${esc(replyId)}" aria-keyshortcuts="Control+Enter Meta+Enter">
          ${label(reply ? 'submitReply' : 'save')}${icon('enter')}
        </button>
      </div>`
  }

  const replies = thread.replies.length && options.showReplies
    ? flattenReplyTree(buildReplyTree(thread.replies)).map(({ reply, depth, parentAuthorName }) => {
        const editing = options.editReplyId === reply.id && !reply.deleted
        const parent = parentAuthorName ? esc(t(lang, 'replyTo', { author: parentAuthorName })) : ''
        const author = esc(reply.author.name)
        const date = esc(formatTime(reply.updatedAt ?? reply.createdAt))
        return `<div class="reply-item${depth ? ' nested' : ''}" style="margin-left:${Math.min(depth, 3) * 8}px">
          <div class="reply-meta">
            <strong class="author-name" title="${author} · ${date}">${author}</strong>
            ${reply.deleted || editing ? '' : actions(reply.author.name, reply.id)}
          </div>
          ${parent ? `<div class="reply-target-label" title="${parent}">↳ ${parent}</div>` : ''}
          ${editing ? form('edit-reply', reply.body, reply.id) :
            `<div class="comment-body${reply.deleted ? ' deleted' : ''}">${reply.deleted ? label('deletedReplyNotice') : esc(reply.body)}</div>`}
          ${reply.deleted ? '' : confirmDelete(reply.id)}
        </div>`
      }).join('')
    : ''
  const count = thread.replies.filter((r) => !r.deleted).length
  const historyTitle = `${label('statusHistoryTitle')} (${thread.statusHistory.length})`
  const history = options.showHistory ? thread.statusHistory.map((entry) =>
    `<div>${esc(entry.by.name)} ${esc(formatStatusAction(lang, entry.action))} · ${esc(formatTime(entry.at))}</div>`
  ).join('') : ''
  const author = esc(thread.author.name)
  const quote = esc(thread.anchor.exact)
  return `<article class="thread-card${resolved ? ' resolved' : ''}${options.active ? ' active' : ''}"
      data-thread-card="${id}" data-line="${startLine}" aria-label="${author} · ${line} · ${status}" tabindex="-1">
    <div class="thread-head">
      <strong class="author-name" title="${author}">${author}</strong>
      ${editMain ? '' : actions(thread.author.name)}
    </div>
    ${quote ? (orphaned
      ? `<div class="quote-box" title="${quote}">${quote}</div>`
      : `<button class="quote-box" type="button" data-action="locate" data-thread-id="${id}"
          title="${quote}" aria-label="${label('locate')} · ${quote}">${quote}</button>`) : ''}
    ${orphaned ? `<span class="drift-label">${label('orphanedAnchor')}</span>` : ''}
    ${editMain ? form('edit-thread', thread.body) : `<div class="comment-body">${esc(thread.body)}</div>`}
    ${confirmDelete()}
    <div class="comment-meta">
      <button type="button" data-action="toggle-history" data-thread-id="${id}" title="${historyTitle}"
        aria-label="${historyTitle}" aria-expanded="${options.showHistory}">
        ${icon('history')}<span class="${resolved ? 'resolved-label' : ''}">${status}</span> · ${line}
      </button>
      <time datetime="${esc(thread.createdAt)}">${time}</time>
    </div>
    ${history ? `<div class="history-list">${history}</div>` : ''}
    ${thread.replies.length ? `<div class="replies">
      <button type="button" class="replies-toggle" data-action="toggle-replies" data-thread-id="${id}"
        aria-expanded="${options.showReplies}">${icon('down')}${esc(t(lang, 'repliesCount', { count }))}</button>
      ${replies ? `<div class="replies-list">${replies}</div>` : ''}
    </div>` : ''}
    ${options.replyingTo !== undefined ? `<div class="reply-form">${form('reply')}</div>` : ''}
  </article>`
}
