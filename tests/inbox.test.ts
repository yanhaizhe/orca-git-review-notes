import { assert, test } from 'orca/testing'
import { contacts, identity, inboxItem, markRead, markUnread, triage } from '../src/inbox'
import {
  addReplyToThread, createThreadRecord, deleteReplyInThread, editReplyInThread,
  filterThreads, mergeReviewThreads, parseReviewThread, serializeReviewThread, setTriage, transitionThreadStatus
} from '../src/store'
import { formatThreadsMarkdownSummary } from '../src/thread-model'

const me = { name: 'Sam', email: 'sam@example.org' }
const peer = { name: 'Sam', email: 'other@example.org' }
const local = { name: 'Sam' }
const initial = () => createThreadRecord({
  filePath: 'doc.md', anchor: { exact: 'Example quote', startLine: 1, endLine: 1 },
  author: me, body: 'Review requested'
})

test('email identities, anonymous names, owner filtering and author filtering stay independent', () => {
  const thread = setTriage(initial(), peer, 'blocker', me)
  assert.equal(identity({ name: 'Renamed', email: 'SAM@example.org' }), identity(me))
  assert.ok(identity(local) !== identity(me) && identity(me) !== identity(peer))
  assert.equal(contacts([thread], local).size, 3)
  assert.equal(filterThreads([thread], { author: 'Sam', assignee: identity(peer), category: 'blocker' }).length, 1)
  assert.equal(filterThreads([thread], { assignee: identity(me) }).length, 0)
  assert.equal(filterThreads([thread], { category: 'suggestion' }).length, 0)
  const empty = markRead(undefined, [], identity(me))
  const owner = inboxItem(thread, identity(peer), empty)
  assert.ok(owner.assigned && owner.todo && owner.assignment && !owner.participated)
  assert.equal(inboxItem(thread, identity(me), empty).todo, false)
  assert.equal(inboxItem(thread, identity(local), empty).assigned, false)
  assert.equal(inboxItem(transitionThreadStatus(thread, 'resolved', peer), identity(peer), empty).todo, false)
  const cleared = setTriage(thread, null, 'question', me)
  assert.equal(filterThreads([cleared], { assignee: 'unassigned' }).length, 1)
  assert.ok(inboxItem(cleared, identity(me), empty).todo)
})

test('unread progress uses IDs, ignores edits and own messages, supports one reply, reminders, deletion and reassignment', () => {
  const thread = initial()
  const one = addReplyToThread(thread, { author: peer, body: 'Old reply' })
  const key = identity(me)
  const baseline = markRead(undefined, [one.thread], key)
  let changed = editReplyInThread(one.thread, one.reply.id, 'Old reply revised')
  changed = addReplyToThread(changed, { author: me, body: 'Self' }).thread
  const two = addReplyToThread(changed, { author: peer, body: 'New A' })
  const three = addReplyToThread(two.thread, { author: local, body: 'New B', parentId: two.reply.id })
  assert.equal(inboxItem(three.thread, key, baseline).unreadCount, 2)
  const partial = markRead(baseline, [three.thread], key, { replyId: two.reply.id })
  assert.deepEqual([...inboxItem(three.thread, key, partial).replyIds], [three.reply.id])
  const removed = deleteReplyInThread(three.thread, three.reply.id)
  assert.equal(inboxItem(removed, key, partial).unread, false)
  const assigned = setTriage(removed, me, 'blocker', peer)
  const seen = markRead(partial, [assigned], key)
  assert.equal(inboxItem(setTriage(assigned, me, 'suggestion', peer), key, seen).unread, false)
  const reassigned = setTriage(setTriage(assigned, peer, 'general', peer), me, 'general', peer)
  assert.ok(inboxItem(reassigned, key, seen).assignment)
  const manual = markUnread(seen, assigned.id)
  assert.ok(inboxItem(assigned, key, manual).unread)
  assert.equal(inboxItem(assigned, key, markRead(manual, [assigned], key)).unread, false)
  assert.ok(!JSON.stringify(seen).includes('Old reply'))
})

test('triage upgrades on demand, rejects invalid data and preserves newer extension fields and stale replies', () => {
  const original = initial()
  assert.equal(setTriage(original, null, 'general', me).schemaVersion, 1)
  const assigned = setTriage(original, peer, 'blocker', me)
  const extra = { ...assigned, review: { ...assigned.review!, newer: { data: 'Keep' } } }
  const saved = setTriage(extra, null, 'suggestion', peer)
  assert.equal(saved.review?.triage?.length, 2)
  assert.deepEqual(triage(saved), { assignee: null, category: 'suggestion' })
  const stale = addReplyToThread(original, { author: peer, body: 'Independent response' })
  const merged = mergeReviewThreads(saved, stale.thread)
  assert.deepEqual(merged.review, saved.review)
  assert.deepEqual(merged.replies, stale.thread.replies)
  assert.deepEqual(JSON.parse(serializeReviewThread(merged)).review.newer, { data: 'Keep' })
  assert.throws(() => setTriage(original, { name: ' ', email: 'x' }, 'question', peer))
  assert.equal(parseReviewThread({ ...assigned, review: { ...assigned.review, triage: [{ id: 'bad' }] } }), null)
  const options = { title: 'Title', metaLine: 'Metadata', openLabel: 'Open', resolvedLabel: 'Resolved', deletedReplyLabel: 'Removed' }
  const summary = formatThreadsMarkdownSummary([assigned], options)
  assert.ok(summary.includes('Owner Sam') && summary.includes('blocker') && !summary.includes('@example.org'))
  const hidden = formatThreadsMarkdownSummary([assigned], { ...options, hideAuthors: true, hideQuotes: true })
  assert.ok(hidden.includes('blocker') && !hidden.includes('Sam') && !hidden.includes('Example quote'))
})

test('suggestion participants are included in tasks, while invalid shared actors are rejected before rendering', () => {
  const thread = initial()
  const item = {
    id: 'sug_1', original: 'Example quote', replacement: 'New text', reason: 'Shorter', status: 'proposed',
    at: thread.updatedAt, by: peer, origin: 'reviewer', binding: '0'.repeat(64)
  }
  const withProposal = (proposal: unknown) => parseReviewThread({
    ...thread, schemaVersion: 2, review: { updatedAt: thread.updatedAt, suggestions: [proposal] }
  })
  const parsed = withProposal(item)!
  const key = identity(peer)
  const mine = inboxItem(parsed, key, markRead(undefined, [], key))
  assert.ok(mine.participated && mine.todo && !mine.unread)
  assert.equal(contacts([parsed], me).size, 2)
  const bad = { name: 'Sam', email: 123 }
  assert.equal(withProposal({ ...item, by: bad }), null)
  assert.equal(withProposal({ ...item, replacement: '   ' }), null)
  assert.ok(withProposal({ ...item, replacement: '' }))
  assert.equal(withProposal({ ...item, status: 'accepted', decision: { by: bad, at: item.at } }), null)
  for (const status of ['rejected', 'withdrawn'] as const) {
    const decided = withProposal({ ...item, status, decision: { by: me, at: item.at } })!
    assert.equal(filterThreads([decided], { suggestions: status }).length, 1)
    assert.equal(filterThreads([decided], { suggestions: 'proposed' }).length, 0)
  }
  const assigned = setTriage(thread, me, 'blocker', peer)
  assert.equal(parseReviewThread({
    ...assigned, review: { ...assigned.review, triage: [{ ...assigned.review!.triage![0], by: bad }] }
  }), null)
})
