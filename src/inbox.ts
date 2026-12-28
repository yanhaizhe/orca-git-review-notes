import type { ReviewAuthor, ReviewCategory, ReviewThread, TriageEvent } from './types'

export const categories: ReviewCategory[] = ['general', 'blocker', 'suggestion', 'question', 'nitpick']

/** Never match two different email identities by their display name. */
export function identity(who: ReviewAuthor): string {
  const email = who.email?.trim().toLowerCase()
  return email ? 'email:' + email : 'name:' + who.name.trim()
}

export function displayIdentity(person: ReviewAuthor) {
  return person.email ? person.name + ' <' + person.email + '>' : person.name
}

// Git identities may have nonstandard addresses. Validate the field types
// before using shared events, without imposing the assignee form's email rule.
export function validActor(value: unknown): value is ReviewAuthor {
  if (!value || typeof value !== 'object') return false
  const { name, email } = value as ReviewAuthor
  return typeof name === 'string' && !!name.trim() && (email === undefined || typeof email === 'string')
}

export function validAssignee(value: unknown): value is ReviewAuthor | null {
  if (value === null) return true
  if (!value || typeof value !== 'object') return false
  const { name, email } = value as ReviewAuthor
  return typeof name === 'string' && !!name.trim() && name.length <= 160 && !Array.from(name).some(char => char.charCodeAt(0) < 32) &&
    (email === undefined || typeof email === 'string' && email.length <= 254 && /^[^\s<>@]+@[^\s<>@]+$/.test(email))
}

export function validTriage(events: unknown): events is TriageEvent[] {
  if (!Array.isArray(events)) return false
  const ids = new Set()
  for (const event of events) {
    if (!event || typeof event.id !== 'string' || !event.id || ids.has(event.id) ||
        !validActor(event.by) || typeof event.at !== 'string' || !event.at ||
        !categories.includes(event.category) || !validAssignee(event.assignee)) return false
    ids.add(event.id)
  }
  return true
}

export function triage(thread: ReviewThread) {
  const last = thread.review?.triage?.at(-1)
  return { assignee: last?.assignee ?? null, category: last?.category ?? 'general' }
}

export function ownerKey(thread: ReviewThread) {
  const { assignee } = triage(thread)
  return assignee ? identity(assignee) : 'unassigned'
}

export function contacts(threads: readonly ReviewThread[], me: ReviewAuthor) {
  const people = new Map<string, ReviewAuthor>()
  const add = (person: ReviewAuthor) => {
    if (validAssignee(person) && !people.has(identity(person))) people.set(identity(person), person)
  }
  add(me)
  for (const thread of threads) {
    add(thread.author)
    for (const reply of thread.replies) if (!reply.deleted) add(reply.author)
    for (const item of thread.review?.suggestions ?? []) {
      add(item.by)
      if (item.decision) add(item.decision.by)
    }
    const assignee = triage(thread).assignee
    if (assignee) add(assignee)
  }
  return people
}

export type InboxFilter = 'all' | 'todo' | 'assigned' | 'started' | 'participated' | 'unread' | 'newReplies'
export interface ReadProgress {
  /** Store event IDs only. A reply edit or sorting change is not a new message. */
  seen: Record<string, string[]>
  reminders: string[]
}

export interface InboxItem {
  started: boolean
  participated: boolean
  assigned: boolean
  todo: boolean
  newReplies: boolean
  unread: boolean
  unreadCount: number
  replyIds: Set<string>
  suggestionIds: Set<string>
  assignment: boolean
}

function events(thread: ReviewThread, me: string) {
  const ids = thread.replies.filter(reply => !reply.deleted && identity(reply.author) !== me)
    .map(reply => 'r:' + reply.id)
  for (const item of thread.review?.suggestions ?? []) {
    if (item.status === 'proposed' && identity(item.by) !== me) ids.push('s:' + item.id)
  }
  const assignment = thread.review?.triage?.at(-1)
  if (assignment?.assignee && identity(assignment.assignee) === me) {
    const history = thread.review!.triage!
    // Recategorizing an existing assignment must not create a second assignment notification.
    let index = history.length - 1
    while (index > 0 && history[index - 1].assignee && identity(history[index - 1].assignee!) === me) index--
    if (identity(history[index].by) !== me) ids.push('a:' + history[index].id)
  }
  return ids
}

export type ReadTarget = { replyId: string } | { suggestionId: string }

export function markRead(
  before: ReadProgress | undefined, threads: readonly ReviewThread[], me: string, target?: ReadTarget
): ReadProgress {
  const only = target && ('replyId' in target ? 'r:' + target.replyId : 's:' + target.suggestionId)
  const seen = { ...before?.seen }
  const clear = new Set<string>()
  for (const thread of threads) {
    const key = ':' + thread.id
    const ids = events(thread, me)
    const alreadySeen = new Set(seen[key])
    const acknowledged = only ? ids.filter(id => id === only || alreadySeen.has(id)) : ids
    if (acknowledged.length) seen[key] = acknowledged
    else delete seen[key]
    if (!only) clear.add(thread.id)
  }
  return { seen, reminders: (before?.reminders ?? []).filter(id => !clear.has(id)) }
}

export function markUnread(before: ReadProgress, threadId: string): ReadProgress {
  return { ...before, reminders: [...new Set([...before.reminders, threadId])] }
}

export function inboxItem(thread: ReviewThread, me: string, progress: ReadProgress): InboxItem {
  const started = identity(thread.author) === me
  const participated = started || thread.replies.some(reply => !reply.deleted && identity(reply.author) === me) ||
    (thread.review?.suggestions ?? []).some(item => identity(item.by) === me || (item.decision && identity(item.decision.by) === me))
  const owner = ownerKey(thread)
  const assigned = owner === me
  const todo = thread.status === 'open' && (assigned || (owner === 'unassigned' && participated))
  const seen = new Set(progress.seen[':' + thread.id] ?? [])
  const pending = events(thread, me).filter(id => !seen.has(id))
  const replyIds = new Set(pending.filter(id => id.startsWith('r:')).map(id => id.slice(2)))
  const suggestionIds = new Set(pending.filter(id => id.startsWith('s:')).map(id => id.slice(2)))
  const unreadCount = pending.length || (progress.reminders.includes(thread.id) ? 1 : 0)
  return {
    started, participated, assigned, todo, replyIds, suggestionIds, newReplies: !!replyIds.size,
    assignment: pending.some(id => id.startsWith('a:')), unread: !!unreadCount, unreadCount
  }
}
