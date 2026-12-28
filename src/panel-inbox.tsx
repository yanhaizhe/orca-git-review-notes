import { atom, Badge, Button, Card, Input, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import {
  categories, contacts, displayIdentity, identity, inboxItem, markRead, markUnread, ownerKey, triage, validAssignee,
  type InboxFilter, type ReadProgress, type ReadTarget
} from './inbox'
import { categoryLabels, t } from './i18n'
import { busyAtom, draftKey, formatShortTime, pageOf, resetThreadPage, runScoped, sameWorkspace } from './panel-common'
import type { ResolvedLanguage, ReviewAuthor, ReviewCategory, ReviewThread, WorkspaceSnapshot } from './types'

// Only stable IDs, never messages, anchor text, or suggestions. The host loads
// this before setup, so restarting the panel cannot silently reset the baseline.
const progressAtom = atom<Record<string, ReadProgress>>('inboxProgress', {}, { persist: 'plugin' })
const filterAtom = atom<InboxFilter>('inboxFilter', 'all')
const ownerAtom = atom('ownerFilter', 'all')
const categoryAtom = atom<ReviewCategory | 'all'>('categoryFilter', 'all')
const focusAtom = atom<string | null>('focusedTask', null)
const queryAtom = atom('personQuery', { filter: '', form: '' })
const formAtom = atom<{
  threadId: string; version: string; owner: string; name: string; email: string; category: ReviewCategory
} | null>('triageForm', null)

function scopeKey(snapshot: WorkspaceSnapshot) {
  return JSON.stringify([draftKey(snapshot), identity(snapshot.currentAuthor)])
}

function saveProgress(snapshot: WorkspaceSnapshot, progress: ReadProgress) {
  set(progressAtom, { ...read(progressAtom), [scopeKey(snapshot)]: progress })
}

export function startInbox(snapshot: WorkspaceSnapshot) {
  if (!snapshot.workspacePath || !snapshot.workspaceId) return
  if (!read(progressAtom)[scopeKey(snapshot)]) {
    saveProgress(snapshot, markRead(undefined, snapshot.threads, identity(snapshot.currentAuthor)))
  }
}

export function resetInboxFilters() {
  set(filterAtom, 'all')
  set(ownerAtom, 'all')
  set(categoryAtom, 'all')
  set(focusAtom, null)
}

export function resetInbox() {
  resetInboxFilters()
  set(queryAtom, { form: '', filter: '' })
  set(formAtom, null)
}

function changeFilter(value: InboxFilter) {
  set(filterAtom, value)
  set(focusAtom, null)
  resetThreadPage()
}

export function inbox(snapshot: WorkspaceSnapshot, threads: ReviewThread[], lang: ResolvedLanguage) {
  const me = identity(snapshot.currentAuthor)
  const progress = read(progressAtom)[scopeKey(snapshot)] ?? markRead(undefined, snapshot.threads, me)
  const people = contacts(snapshot.threads, snapshot.currentAuthor)
  const items = new Map(snapshot.threads.map(thread => [thread.id, inboxItem(thread, me, progress)]))
  const filter = read(filterAtom)
  const category = read(categoryAtom)
  const owner = read(ownerAtom)
  const matching = threads.filter(thread =>
    (category === 'all' || triage(thread).category === category) && (owner === 'all' || ownerKey(thread) === owner))
  const tasks = matching.filter(thread => items.get(thread.id)?.todo)
  const cursor = read(focusAtom)
  const index = tasks.findIndex(thread => thread.id === cursor)
  const unread = matching.reduce((sum, thread) => sum + (items.get(thread.id)?.unreadCount ?? 0), 0)
  const visible = filter === 'todo' && index >= 0 ? [tasks[index]] :
    filter === 'all' ? matching : matching.filter(thread => items.get(thread.id)?.[filter])
  const filters = [
    filter === 'all' ? '' : t(lang, filter),
    category === 'all' ? '' : t(lang, category),
    owner === 'all' ? '' : owner === 'unassigned' ? t(lang, 'unassigned') :
      people.has(owner) ? displayIdentity(people.get(owner)!) : owner
  ].filter(Boolean)
  function acknowledge(rows: ReviewThread[], target?: ReadTarget) {
    const before = read(progressAtom)[scopeKey(snapshot)]
    saveProgress(snapshot, markRead(before, rows, me, target))
  }
  function remind(threadId: string) {
    saveProgress(snapshot, markUnread(read(progressAtom)[scopeKey(snapshot)] ?? progress, threadId))
  }
  return {
    filter, category, owner, people, items, tasks, index, unread, visible, filters, acknowledge, remind,
    blockers: matching.filter(thread => thread.status === 'open' && triage(thread).category === 'blocker').length
  }
}

export type Inbox = ReturnType<typeof inbox>

export function inboxBar(view: Inbox, lang: ResolvedLanguage) {
  const { filter, tasks, index, unread, visible, items } = view
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap align="center">
        <Button size="xs" variant={filter === 'todo' ? 'solid' : 'outline'}
          onPress={() => changeFilter(filter === 'todo' ? 'all' : 'todo')}>
          {t(lang, 'todo') + ' (' + tasks.length + ')'}
        </Button>
        <Button size="xs" variant={filter === 'unread' ? 'solid' : 'outline'}
          onPress={() => changeFilter(filter === 'unread' ? 'all' : 'unread')}>
          {t(lang, 'unread') + ' (' + unread + ')'}
        </Button>
        {tasks.length ? <Button size="xs" variant="ghost" onPress={() => {
          set(filterAtom, 'todo')
          set(focusAtom, tasks[(index + 1) % tasks.length].id)
          resetThreadPage()
        }}>{t(lang, 'todoNext')}</Button> : null}
        {view.blockers ? <Badge tone="danger">{t(lang, 'blockers', { count: view.blockers })}</Badge> : null}
      </Row>
      {filter === 'todo' ? <Text size="xs" muted>{t(lang, 'todoHint')}</Text> : null}
      {filter === 'todo' && index >= 0 ? <Row gap="xs" wrap>
        <Text size="xs">{t(lang, 'focusedTasks', { index: index + 1, count: tasks.length })}</Text>
        <Button variant="ghost" size="xs" onPress={() => changeFilter('todo')}>{t(lang, 'showTodo')}</Button>
      </Row> : null}
      {filter === 'unread' || filter === 'newReplies' ? <Text size="xs" muted>{t(lang, 'localReadHint')}</Text> : null}
      {visible.some(thread => items.get(thread.id)?.unread) ? (
        <Button size="xs" variant="ghost" onPress={() => view.acknowledge(visible)}>{t(lang, 'readAll')}</Button>
      ) : null}
    </Stack>
  )
}

function personSelect(
  people: Map<string, ReviewAuthor>, owner: string, kind: 'filter' | 'form', lang: ResolvedLanguage,
  change: (value: string) => void
) {
  const query = read(queryAtom)[kind]
  const label = t(lang, 'owner')
  const options = [
    ...(kind === 'filter' ? [{ value: 'all', label: t(lang, 'allOwners') }] : []),
    { value: 'unassigned', label: t(lang, 'unassigned') },
    ...(kind === 'form' ? [{ value: 'custom', label: t(lang, 'newOwner') }] : [])
  ]
  if (!options.some(option => option.value === owner)) {
    options.push({ value: owner, label: people.has(owner) ? displayIdentity(people.get(owner)!) : owner })
  }
  let length = 0
  let more = false
  for (const [key, person] of people) {
    const title = displayIdentity(person)
    if (owner === key || !title.toLowerCase().includes(query.trim().toLowerCase())) continue
    length += title.length
    if (options.length >= 80 || length > 5000) { more = true; break }
    options.push({ value: key, label: title })
  }
  return <Stack gap="xs">
    {more || query ? <Input type="search" label={label + ' · ' + t(lang, 'narrowOptions')} value={query}
      onChange={value => set(queryAtom, { ...read(queryAtom), [kind]: value })} /> : null}
    <Select label={label} value={owner} options={options} onChange={change} />
  </Stack>
}

export function inboxFilters(view: Inbox, snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const personal: InboxFilter[] = ['all', 'todo', 'assigned', 'started', 'participated', 'newReplies', 'unread']
  return (
    <Stack gap="xs">
      <Select label={t(lang, 'personalFilter')} value={view.filter} options={personal.map(value => ({
        value, label: t(lang, value === 'all' ? 'inboxAll' : value)
      }))} onChange={value => changeFilter(value as InboxFilter)} />
      {!snapshot.currentAuthor.email ? <Text size="xs" muted>{t(lang, 'identityHint')}</Text> : null}
      {personSelect(view.people, view.owner, 'filter', lang, value => {
        set(ownerAtom, value)
        resetThreadPage()
      })}
      <Select label={t(lang, 'category')} value={view.category}
        options={[{ value: 'all', label: t(lang, 'allCategories') },
          ...categories.map(value => ({ value, label: t(lang, value) }))]}
        onChange={value => { set(categoryAtom, value as ReviewCategory | 'all'); resetThreadPage() }} />
    </Stack>
  )
}

export function unreadReply(view: Inbox, thread: ReviewThread, replyId: string, lang: ResolvedLanguage) {
  return view.items.get(thread.id)?.replyIds.has(replyId) ? (
    <Row gap="xs" wrap>
      <Badge tone="accent">{t(lang, 'newReplies')}</Badge>
      <Button size="xs" variant="ghost" onPress={() => view.acknowledge([thread], { replyId })}>{t(lang, 'readReply')}</Button>
    </Row>
  ) : null
}

export function renderTriage(view: Inbox, thread: ReviewThread, lang: ResolvedLanguage, refresh: () => Promise<void>) {
  const { assignee, category } = triage(thread)
  const item = view.items.get(thread.id)!
  const form = read(formAtom)
  const open = form?.threadId === thread.id
  const selected = open && form.owner === 'custom' ?
    { name: form.name.trim(), ...(form.email.trim() ? { email: form.email.trim() } : {}) } :
    open && form.owner !== 'unassigned' ? view.people.get(form.owner) : null
  const valid = validAssignee(selected)
  const history = pageOf([...(thread.review?.triage ?? [])].reverse(), 'triage:' + thread.id, 4, lang)
  const stale = open && form.version !== thread.updatedAt
  const busy = read(busyAtom)
  const update = (change: Partial<NonNullable<typeof form>>) => {
    const current = read(formAtom)
    if (current?.threadId === thread.id) set(formAtom, { ...current, ...change })
  }
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap align="center">
        {category !== 'general' ? <Badge tone={category === 'blocker' ? 'danger' : 'accent'}>{t(lang, category)}</Badge> : null}
        {assignee ? <Text size="xs" weight="medium">{t(lang, 'owner') + ' · ' + assignee.name}</Text> : null}
        {item.assignment ? <Badge tone="accent">{t(lang, 'assignmentNotice')}</Badge> : null}
        {item.unread ? <Badge tone="accent">{t(lang, 'unreadCount', { count: item.unreadCount })}</Badge> : null}
        <Button size="xs" variant="ghost" onPress={() => item.unread ? view.acknowledge([thread]) : view.remind(thread.id)}>
          {t(lang, item.unread ? 'readThread' : 'unreadThread')}
        </Button>
        <Button size="xs" variant="ghost" onPress={() => {
          set(queryAtom, { ...read(queryAtom), form: '' })
          set(formAtom, open ? null : {
            threadId: thread.id, version: thread.updatedAt, owner: ownerKey(thread), name: '', email: '', category
          })
        }}>{t(lang, open ? 'cancel' : 'assign')}</Button>
      </Row>
      {open ? <Card title={t(lang, 'assign')}>
        <Stack gap="xs">
          {personSelect(view.people, form.owner, 'form', lang, owner => update({ owner }))}
          {form.owner === 'custom' ? (
            <Stack gap="xs">
              <Input label={t(lang, 'personName')} value={form.name} onChange={name => update({ name })} />
              <Input label={t(lang, 'personEmail')} value={form.email} onChange={email => update({ email })} />
            </Stack>
          ) : null}
          <Select label={t(lang, 'category')} value={form.category}
            options={Object.entries(categoryLabels(lang)).map(([value, label]) => ({ value, label }))}
            onChange={value => update({ category: value as ReviewCategory })} />
          <Text size="xs" muted>{t(lang, 'ownerHint')}</Text>
          {stale || !valid ? <Text size="xs" tone="warning">{t(lang, stale ? 'ownerChanged' : 'invalidAssignee')}</Text> : null}
          <Button size="xs" disabled={busy || stale || !valid} tone="accent" onPress={() => {
            if (!valid || stale) return
            void runScoped(async scope => {
              await plugin.request('notes.setTriage', {
                ...scope, threadId: thread.id, expectedUpdatedAt: form.version, category: form.category, assignee: selected
              })
              if (!sameWorkspace(scope)) return
              set(formAtom, null)
              await refresh()
            })
          }}>{t(lang, 'ownerSave')}</Button>
          {history.items.length ? <Stack gap="xs">
            <Text size="xs" weight="medium">{t(lang, 'ownerHistory')}</Text>
            {history.items.map(event => <Text size="xs" key={event.id}>
              {formatShortTime(event.at) + ' · ' + event.by.name + ' → ' +
                (event.assignee ? displayIdentity(event.assignee) : t(lang, 'unassigned')) + ' · ' + t(lang, event.category)}
            </Text>)}
            {history.controls}
          </Stack> : null}
        </Stack>
      </Card> : null}
    </Stack>
  )
}
