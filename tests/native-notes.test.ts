import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { createNativeBridge } from '../src/native-bridge'
import {
  nativeKey,
  nativeViewChanged,
  resolveNativeEditedCard,
  synchronizeNotes,
  type SyncRequest
} from '../src/native-notes'
import { planNoteWrite, type NativeNote, type NativeWorkspace } from '../src/native-runtime'
import {
  addReplyToThread, createThreadRecord, deleteReplyInThread, deleteThreadFromDisk, readAllThreadsFromDisk,
  setTriage, transitionThreadStatus, updateThreadBody, writeThreadToDisk
} from '../src/store'

const filePath = 'docs/review.md'
const original = '# Plan\n\nThe important passage.\n'
const author = { name: 'Alex', email: 'alex@example.com' }

function note(id: string, body: string, changes: Partial<NativeNote> = {}): NativeNote {
  return {
    id, worktreeId: 'demo', filePath, source: 'markdown', side: 'modified',
    selectedText: 'important passage', lineNumber: 3, body, createdAt: Date.now(), ...changes
  }
}

function memoryStorage(values: Map<string, JsonValue>): OrcaWorkerApi['storage'] {
  return {
    get: key => Promise.resolve(values.get(key) ?? null),
    set(key, value) {
      values.set(key, value)
      return Promise.resolve()
    },
    delete(key) {
      values.delete(key)
      return Promise.resolve()
    },
    keys: () => Promise.resolve([...values.keys()]),
    onDidChange: () => ({ dispose() {} })
  }
}

async function fixture(run: (ctx: SyncRequest) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'orca-native-notes-'))
  const host: NativeWorkspace = {
    id: 'demo', notes: [],
    apply(add, remove) {
      assert.ok(remove.every(n => n.source === 'markdown' && n.worktreeId === 'demo' &&
        (n.id.startsWith('grn:') || /^\/git(?:[ \u3000]|\r?\n)/.test(n.body))))
      const plan = planNoteWrite(host.id, host.notes, add, remove)
      const delivered = new Set(plan.deliveredDiffCommentSnapshots.map(snapshot => snapshot.id))
      host.notes = plan.diffComments.filter(n => !delivered.has(n.id))
      assert.equal(new Set(host.notes.map(n => n.id)).size, host.notes.length)
      return Promise.resolve(host.notes)
    }
  }
  try {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, filePath), original, 'utf8')
    await run({
      workspaceId: 'ws-test', root, dir: '.orca-reviews', host, language: 'zh-CN', showResolved: true,
      preferences: { since: Date.now() - 10, dir: '.orca-reviews', displayed: [] },
      getAuthor: () => Promise.resolve({ author, headCommit: 'abcd' }),
      checkActive: () => Promise.resolve()
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function sync(ctx: SyncRequest) {
  const result = await synchronizeNotes(ctx)
  ctx.preferences.displayed = result.displayed
  return result
}

test('new native /git notes are imported once without copying private or diff comments', () =>
  fixture(async ctx => {
    const privateNotes = [
      note('a', 'private reminder'), note('b', '/git old note', { createdAt: 5 }),
      note('c', '/git code', { source: 'diff' }), note('d', '/git other', { worktreeId: 'other' }),
      note('e', '/git traversal', { filePath: '../file.md' }), note('f', 'prefix /git not a command'),
      note('g', '/github issue'), note('h', '/git '), note('i', '/git sent', { sentAt: Date.now() }),
      note('j', '/git abs', { filePath: '/etc/notes.md' }), note('k', '/git not markdown', { filePath: 'app.ts' }),
      note('l', '/GIT uppercase'), note('m', '/git\ttab'), note('n', ' /git example')
    ]
    ctx.host.notes = [...privateNotes, note('first', '/git verify the deadline')]
    const first = await sync(ctx)
    assert.equal(first.imported, 1)
    assert.equal(first.shown, 1)
    const [thread] = await readAllThreadsFromDisk(ctx.root)
    assert.equal(thread.body, 'verify the deadline')
    assert.equal(thread.anchor.exact, 'important passage')
    assert.equal(thread.anchor.startLine, 3)
    assert.equal(thread.anchor.startColumn, 5)
    assert.ok(thread.anchor.prefix?.includes('The '))
    assert.equal(thread.anchor.suffix, '.\n')
    assert.equal(thread.anchor.baseCommit, 'abcd')
    assert.equal(thread.filePath, filePath)
    const card = ctx.host.notes[privateNotes.length]
    assert.equal(card.body, '[Git · Alex] verify the deadline')
    assert.ok(!JSON.stringify(card).includes(author.email))
    assert.ok(!JSON.stringify(thread).includes('private reminder'))
    assert.equal((await sync(ctx)).imported, 0)
    assert.deepEqual(ctx.host.notes, [...privateNotes, card])
    assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 1)
    assert.equal(await readFile(join(ctx.root, filePath), 'utf8'), original)
    await sync({ ...ctx, disable: true })
    assert.deepEqual(ctx.host.notes, privateNotes)
    assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 1)
  }))

test('Git replies, moved passages, status and deletion change only the matching native card', () =>
  fixture(async ctx => {
    const local = note('a', 'private')
    ctx.host.notes = [local]
    const thread = createThreadRecord({
      author, filePath, body: 'draft', anchor: { exact: 'important passage', startLine: 1, endLine: 1 }
    })
    await writeThreadToDisk(ctx.root, thread)
    await sync(ctx)
    assert.equal(ctx.host.notes[1].lineNumber, 3)
    const reply = addReplyToThread(thread, { author: { name: 'Bo' }, body: 'agreed' })
    await writeThreadToDisk(ctx.root, transitionThreadStatus(reply.thread, 'resolved', author))
    await writeFile(join(ctx.root, filePath), 'Intro\n\n' + original, 'utf8')
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 2)
    assert.equal(ctx.host.notes[1].lineNumber, 5)
    assert.ok(ctx.host.notes[1].body.includes('已解决'))
    assert.ok(ctx.host.notes[1].body.includes('↳ Bo  agreed'))
    await sync({ ...ctx, showResolved: false })
    assert.deepEqual(ctx.host.notes, [local])
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 2)
    await deleteThreadFromDisk(ctx.root, thread.id)
    await sync(ctx)
    assert.deepEqual(ctx.host.notes, [local])
  }))

test('refresh can restore a hidden card, but never reverts a local edit or writes it to Git', () =>
  fixture(async ctx => {
    ctx.host.notes = [note('one', '/git public')]
    await sync(ctx)
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 1), false)
    ctx.host.notes = []
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 1), true)
    assert.equal((await sync(ctx)).shown, 0)
    assert.equal((await sync({ ...ctx, restore: true })).shown, 1)
    const copy = { ...ctx.host.notes[0], body: 'local changes' }
    ctx.host.notes = [copy]
    assert.ok(nativeViewChanged(ctx.host, ctx.preferences, 1))
    assert.equal((await sync(ctx)).edited, 1)
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, 'public')
    await sync({ ...ctx, disable: true })
    assert.deepEqual(ctx.host.notes, [copy])
  }))

test('native cards group a later follow-up under its actual parent even with the same author', () =>
  fixture(async ctx => {
    const topic = createThreadRecord({ author, filePath, body: 'scope', anchor: { exact: 'passage', startLine: 3, endLine: 3 } })
    const first = addReplyToThread(topic, { author, body: 'first question' })
    const other = addReplyToThread(first.thread, { author, body: 'second question' })
    const nested = addReplyToThread(other.thread, { author, parentId: first.reply.id, body: 'first answer' })
    await writeThreadToDisk(ctx.root, nested.thread)
    await sync(ctx)
    const lines = ctx.host.notes[0].body.split('\n')
    assert.equal(lines[1], '#1 Alex  first question')
    assert.ok(lines[2].startsWith('　↳ #1.1 Alex') && lines[2].endsWith('first answer'))
    assert.equal(lines[3], '#2 Alex  second question')
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].replies[2].parentId, first.reply.id)
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 1)
    const deeper = addReplyToThread(nested.thread, { author, parentId: nested.reply.id, body: 'follow up' })
    await writeThreadToDisk(ctx.root, deeper.thread)
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 1)
    assert.ok(ctx.host.notes[0].body.includes('#1 Alex  「first question」'))
    assert.ok(ctx.host.notes[0].body.includes('#1.1.1 Alex'))
    assert.ok(!ctx.host.notes[0].body.includes('另有'))
  }))

test('a parent outside the native summary is quoted once and a deleted parent stays a placeholder', () =>
  fixture(async ctx => {
    const thread = createThreadRecord({
      author, filePath, body: 'topic '.repeat(600), anchor: { exact: 'passage', startLine: 3, endLine: 3 }
    })
    const first = addReplyToThread(thread, { author, body: 'older\nquestion' })
    const sibling = addReplyToThread(first.thread, { author, body: 'other question' })
    const one = addReplyToThread(sibling.thread, { author, parentId: first.reply.id, body: 'first answer' })
    const two = addReplyToThread(one.thread, { author, parentId: first.reply.id, body: 'second answer' })
    const nested = addReplyToThread(two.thread, { author, parentId: one.reply.id, body: 'follow-up' })
    await writeThreadToDisk(ctx.root, nested.thread)
    await sync(ctx)
    const preview = ctx.host.notes[0].body
    assert.equal(preview.split('「older question」').length, 2)
    assert.ok(!preview.includes('other question'))
    assert.ok(preview.includes('　↳ #1.1 Alex  first answer\n　　↳ #1.1.1 Alex\n　　　follow-up\n　↳ #1.2 Alex  second answer'))
    assert.ok(preview.endsWith('… 另有 1 条回复'))
    assert.ok(preview.length <= 2400)
    await writeThreadToDisk(ctx.root, deleteReplyInThread(nested.thread, first.reply.id))
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 1)
    assert.ok(ctx.host.notes[0].body.includes('#1 [该回复已删除]'))
    assert.ok(ctx.host.notes[0].body.endsWith('… 另有 1 条回复'))
    assert.ok(!ctx.host.notes[0].body.includes('older'))
    await sync({ ...ctx, language: 'en' })
    assert.ok(ctx.host.notes[0].body.includes('#1 [Reply deleted]'))
  }))

test('interrupted native conversion retries safely and refuses to write after switching workspaces', () =>
  fixture(async ctx => {
    const input = note('incoming', '/git test a retry')
    ctx.host.notes = [input]
    await assert.rejects(sync({ ...ctx, checkActive: () => Promise.reject(new Error('workspace changed')) }))
    assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 0)
    const apply = ctx.host.apply
    ctx.host.apply = () => Promise.reject(new Error('host offline'))
    await assert.rejects(sync(ctx))
    assert.deepEqual(ctx.host.notes, [input])
    const threads = await readAllThreadsFromDisk(ctx.root)
    assert.equal(threads.length, 1)
    ctx.host.apply = apply
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 1)
    assert.deepEqual(await readAllThreadsFromDisk(ctx.root), threads)
  }))

test('a malformed file cannot erase its card or duplicate a different updated thread', () =>
  fixture(async ctx => {
    ctx.host.notes = [note('first', '/git one'), note('second', '/git two')]
    await sync(ctx)
    const [a, b] = await readAllThreadsFromDisk(ctx.root)
    await writeFile(join(ctx.root, ctx.dir, 'threads', a.id + '.json'), 'in conflict', 'utf8')
    await writeThreadToDisk(ctx.root, updateThreadBody(b, 'revised'))
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 2)
    assert.ok(ctx.host.notes.some(n => n.body.endsWith('revised')))
    assert.ok(ctx.host.notes.some(n => n.body.endsWith(a.body)))
  }))

test('linked Markdown, thread files and review folders never redirect native imports', () =>
  fixture(async ctx => {
    if (process.platform === 'win32') return
    await symlink(join(ctx.root, filePath), join(ctx.root, 'link.md'))
    const input = note('link', '/git linked', { filePath: 'link.md' })
    ctx.host.notes = [input]
    assert.equal((await sync(ctx)).imported, 0)
    await symlink(join(ctx.root, 'docs'), join(ctx.root, ctx.dir))
    ctx.host.notes = [note('one', '/git first')]
    await assert.rejects(sync(ctx))
    assert.equal(ctx.host.notes[0].body, '/git first')
    await rm(join(ctx.root, ctx.dir))
    await sync(ctx)
    const [thread] = await readAllThreadsFromDisk(ctx.root)
    const path = join(ctx.root, ctx.dir, 'threads', thread.id + '.json')
    await rm(path)
    await symlink(join(ctx.root, filePath), path)
    await assert.rejects(writeThreadToDisk(ctx.root, thread))
    assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
    assert.equal(await readFile(join(ctx.root, filePath), 'utf8'), original)
    await sync(ctx)
    assert.equal(ctx.host.notes[0].body, '[Git · Alex] first')
  }))

test('native bridge is opt-in per local workspace and stores no note bodies', () =>
  fixture(async ctx => {
    const values = new Map<string, JsonValue>()
    let calls = 0
    let active = ctx
    const bridge = createNativeBridge({
      storage: memoryStorage(values),
      current: () => Promise.resolve(active),
      connect: () => {
        calls++
        return Promise.resolve(ctx.host)
      },
      serialize: run => run(), onChange() {}
    })
    try {
      await bridge.refresh()
      assert.equal(calls, 0)
      await bridge.set(ctx, true)
      assert.ok((await bridge.status(ctx)).enabled)
      ctx.host.notes = [note('normal', 'local reminder'), note('share', '/git for the team')]
      await bridge.refresh()
      const persisted = JSON.stringify(values.get(nativeKey(ctx)))
      assert.ok(!persisted.includes('local reminder') && !persisted.includes('for the team'))
      active = { ...ctx, workspaceId: 'a different worktree' }
      assert.equal((await bridge.status(active)).enabled, false)
      await bridge.refresh()
      assert.equal(calls, 2)
      active = ctx
      await bridge.set(ctx, false)
      assert.equal(ctx.host.notes.length, 1)
      assert.equal(ctx.host.notes[0].body, 'local reminder')
      assert.equal(values.size, 0)
      await bridge.refresh()
      assert.equal(calls, 3)
    } finally {
      bridge.close()
    }
  }))

test('supports full-width space and newline /git notes, reports skipped imports, and resolves local edits', () =>
  fixture(async ctx => {
    if (process.platform !== 'win32') {
      await symlink(join(ctx.root, filePath), join(ctx.root, 'linked.md'))
    }
    ctx.host.notes = [
      note('fw', '/git　中文全角空格'),
      note('nl', '/git\n多行批注内容'),
      ...(process.platform !== 'win32' ? [note('sym', '/git symlink skipped', { filePath: 'linked.md' })] : [])
    ]
    const imported = await sync(ctx)
    assert.equal(imported.imported, 2)
    if (process.platform !== 'win32') {
      assert.deepEqual(imported.skippedImports, [{ filePath: 'linked.md', reason: 'symlink' }])
    }
    const threads = await readAllThreadsFromDisk(ctx.root)
    assert.deepEqual(threads.map(t => t.body).sort(), ['中文全角空格', '多行批注内容'].sort())

    // Simulate editing the first projected Git card locally, then pushing back to Git
    const firstCard = ctx.host.notes.find(n => n.body.includes('中文全角空格'))!
    const editedCard = { ...firstCard, body: '[Git · Alex] 修改后的正文' }
    ctx.host.notes = ctx.host.notes.map(n => (n === firstCard ? editedCard : n))
    const afterEdit = await sync(ctx)
    assert.equal(afterEdit.edited, 1)
    assert.equal(afterEdit.editedThreads.length, 1)
    const editedThreadId = afterEdit.editedThreads[0].threadId

    // Push local edit back to Git
    const pushResult = await resolveNativeEditedCard({ ...ctx, threadId: editedThreadId, action: 'push' })
    assert.equal(pushResult.updatedGit, true)
    const updatedThreads = await readAllThreadsFromDisk(ctx.root)
    assert.equal(updatedThreads.find(t => t.id === editedThreadId)?.body, '修改后的正文')
    const afterPush = await sync(ctx)
    assert.equal(afterPush.edited, 0)

    // Edit again locally, then discard local edit and restore Git card
    const secondCard = ctx.host.notes.find(n => n.body.includes('修改后的正文'))!
    ctx.host.notes = ctx.host.notes.map(n => (n === secondCard ? { ...n, body: 'discard me' } : n))
    assert.equal((await sync(ctx)).edited, 1)
    const restoreResult = await resolveNativeEditedCard({ ...ctx, threadId: editedThreadId, action: 'restore' })
    assert.equal(restoreResult.updatedGit, false)
    assert.equal((await sync(ctx)).edited, 0)
    assert.ok(ctx.host.notes.some(n => n.body === '[Git · Alex] 修改后的正文'))
  }))

test('native bridge reports storageDirChanged reason when review directory changes', () =>
  fixture(async ctx => {
    const values = new Map<string, JsonValue>()
    let active = ctx
    const bridge = createNativeBridge({
      storage: memoryStorage(values),
      current: () => Promise.resolve(active),
      connect: () => Promise.resolve(ctx.host),
      serialize: run => run(),
      onChange() {}
    })
    try {
      await bridge.set(ctx, true)
      active = { ...ctx, dir: 'docs/reviews' }
      const statusBefore = await bridge.status(active)
      assert.equal(statusBefore.enabled, false)
      assert.equal(statusBefore.disabledReason, 'storageDirChanged')
      await bridge.refresh()
      const statusAfter = await bridge.status(active)
      assert.equal(statusAfter.enabled, false)
      assert.equal(statusAfter.disabledReason, 'storageDirChanged')
    } finally {
      bridge.close()
    }
  }))

test('restoring a card updates the same ID in place and cannot replace an unrelated note', () => {
  const local = note('private', 'Personal')
  const edited = note('grn:v1:scope:thread_1:original', 'Locally edited', { updatedAt: Date.now() + 5 })
  const restored = { ...edited, body: 'Original' }
  const plan = planNoteWrite('demo', [local, edited], [restored], [edited])
  assert.deepEqual(plan.diffCommentsBase, [local, edited])
  assert.deepEqual(plan.deliveredDiffCommentSnapshots, [])
  assert.equal(plan.diffComments.length, 2)
  assert.deepEqual(plan.diffComments[0], local)
  assert.equal(plan.diffComments[1].id, edited.id)
  assert.equal(plan.diffComments[1].body, 'Original')
  assert.ok(plan.diffComments[1].updatedAt! > edited.updatedAt!)
  assert.throws(() => planNoteWrite('demo', [local], [{ ...local, body: 'Other' }], [local]))
  assert.throws(() => planNoteWrite('demo', [edited], [restored], []))
  assert.throws(() => planNoteWrite('demo', [edited], [restored, restored], [edited]))
  assert.throws(() => planNoteWrite('demo', [edited], [restored], [{ ...edited, body: 'stale' }]))
})

test('push extracts only the edited main text, rejecting changes to generated replies and stale cards', () =>
  fixture(async ctx => {
    const source = createThreadRecord({
      author, filePath, body: 'First\nparagraph', anchor: { exact: 'important passage', startLine: 3, endLine: 3 }
    })
    const thread = addReplyToThread(source, { author, body: 'Reply text' }).thread
    await writeThreadToDisk(ctx.root, thread)
    await sync(ctx)
    const local = ctx.host.notes[0]
    const push = { ...ctx, action: 'push' as const, threadId: thread.id }
    ctx.host.notes = [{ ...local, body: local.body.replace('Reply text', 'Modified summary') }]
    const invalid = (await sync(ctx)).editedThreads[0]
    assert.equal(invalid.blocked, 'summary')
    await assert.rejects(resolveNativeEditedCard(push))
    ctx.host.notes = [{ ...local, body: local.body.replace('First', 'New') }]
    const valid = (await sync(ctx)).editedThreads[0]
    assert.equal(valid.blocked, undefined)
    assert.ok(valid.editVersion && valid.editVersion !== invalid.editVersion)
    await assert.rejects(resolveNativeEditedCard({ ...push, expectedEdit: invalid.editVersion }))
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, source.body)
    await resolveNativeEditedCard({ ...push, expectedEdit: valid.editVersion })
    const [updated] = await readAllThreadsFromDisk(ctx.root)
    assert.equal(updated.body, 'New\nparagraph')
    assert.deepEqual(updated.replies, thread.replies)
    assert.equal(ctx.host.notes[0].body.split('Reply text').length, 2)
    const edited = { ...ctx.host.notes[0], body: ctx.host.notes[0].body.replace('New', 'Local') }
    ctx.host.notes = [edited]
    await writeThreadToDisk(ctx.root, updateThreadBody(updated, 'Another reviewer'))
    assert.equal((await sync(ctx)).editedThreads[0].blocked, 'changed')
    await assert.rejects(resolveNativeEditedCard(push))
    assert.deepEqual(ctx.host.notes, [edited])
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, 'Another reviewer')
  }))

test('truncated cards cannot overwrite a full body, and restoration requires both sources', () =>
  fixture(async ctx => {
    const privateNote = note('private', 'Keep this')
    ctx.host.notes = [privateNote]
    const source = createThreadRecord({
      author, filePath, body: 'Original ' + '字'.repeat(1000) + ' end',
      anchor: { exact: 'important passage', startLine: 3, endLine: 3 }
    })
    const thread = addReplyToThread(source, { author, body: 'Reply text' }).thread
    await writeThreadToDisk(ctx.root, thread)
    await sync(ctx)
    const card = ctx.host.notes[1]
    const edited = { ...card, body: card.body.replace('Original', 'Local') }
    ctx.host.notes = [privateNote, edited]
    const params = { ...ctx, threadId: thread.id }
    assert.equal((await sync(ctx)).editedThreads[0].blocked, 'truncated')
    await assert.rejects(resolveNativeEditedCard({ ...params, action: 'push' }))
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, source.body)
    await resolveNativeEditedCard({ ...params, action: 'restore' })
    assert.equal(ctx.host.notes.length, 2)
    assert.equal(ctx.host.notes[1].id, card.id)
    assert.equal(ctx.host.notes[1].body, card.body)
    ctx.host.notes = [privateNote, edited]
    await rm(join(ctx.root, filePath))
    assert.equal((await sync(ctx)).editedThreads[0].blocked, 'unavailable')
    await assert.rejects(resolveNativeEditedCard({ ...params, action: 'restore' }))
    await writeFile(join(ctx.root, filePath), original, 'utf8')
    await deleteThreadFromDisk(ctx.root, thread.id)
    await assert.rejects(resolveNativeEditedCard({ ...params, action: 'restore' }))
    assert.deepEqual(ctx.host.notes, [privateNote, edited])
    assert.equal((await sync(ctx)).edited, 1)
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 0), false)
    ctx.host.notes = [privateNote]
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 0), true)
  }))

test('offline disable survives a restart, removes only generated cards and never resumes imports', () =>
  fixture(async ctx => {
    const data = new Map<string, JsonValue>()
    let offline = false
    const makeBridge = () => createNativeBridge({
      storage: memoryStorage(data),
      current: () => Promise.resolve(ctx),
      connect: () => offline ? Promise.reject(new Error('offline')) : Promise.resolve(ctx.host),
      serialize: run => run(),
      onChange() {}
    })
    let bridge = makeBridge()
    try {
      await bridge.set(ctx, true)
      ctx.host.notes = [note('import', '/git team')]
      await bridge.refresh()
      assert.ok(ctx.host.notes[0].id.startsWith('grn:'))
      const originalCard = ctx.host.notes[0]
      const edited = { ...originalCard, body: 'local only' }
      ctx.host.notes = [edited, note('private', 'personal')]
      await bridge.refresh()
      const item = (await bridge.status(ctx)).editedThreads![0]
      const copy = await bridge.readEdit(ctx, item.threadId, item.editVersion!)
      assert.equal(copy.body, edited.body)
      await assert.rejects(bridge.readEdit(ctx, 'private', item.editVersion!))
      assert.equal(JSON.stringify([...data.values()]).includes(edited.body), false)
      ctx.host.notes = [{ ...edited, body: 'modified again' }]
      await assert.rejects(bridge.readEdit(ctx, item.threadId, item.editVersion!))
      ctx.host.notes = [originalCard]
      offline = true
      const status = await bridge.set(ctx, false)
      assert.equal(status.enabled, false)
      assert.equal(status.cleanupPending, true)
      bridge.close()
      bridge = makeBridge()
      assert.equal((await bridge.status(ctx)).cleanupPending, true)
      const local = note('not-shared', '/git keep private while disabled')
      ctx.host.notes.push(local)
      offline = false
      await bridge.refresh()
      assert.deepEqual(ctx.host.notes, [local])
      assert.equal(data.size, 0)
      assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 1)
    } finally {
      bridge.close()
    }
  }))


test('removing the last skipped native import clears the warning without saving its text', () =>
  fixture(async ctx => {
    ctx.host.notes = [note('invalid', '/git do not persist', { filePath: '../unavailable.md' })]
    const result = await sync(ctx)
    assert.equal(result.skippedImports[0].reason, 'invalidPath')
    assert.equal(JSON.stringify(ctx.preferences).includes('do not persist'), false)
    ctx.host.notes = []
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 0), true)
    assert.deepEqual((await sync(ctx)).skippedImports, [])
    assert.equal(nativeViewChanged(ctx.host, ctx.preferences, 0), false)
  }))

test('native cards show shared category and owner without exposing an assignment email', () =>
  fixture(async ctx => {
    const thread = createThreadRecord({
      author, filePath, body: 'Check the owner', anchor: { exact: 'important passage', startLine: 3, endLine: 3 }
    })
    const assigned = setTriage(thread, { name: 'Reviewer', email: 'owner@example.org' }, 'blocker', author)
    await writeThreadToDisk(ctx.root, assigned)
    await sync(ctx)
    assert.ok(ctx.host.notes[0].body.includes('阻塞'))
    assert.ok(ctx.host.notes[0].body.includes('→ Reviewer'))
    assert.ok(!ctx.host.notes[0].body.includes('@'))
    await writeThreadToDisk(ctx.root, setTriage(assigned, null, 'question', author))
    await sync(ctx)
    assert.equal(ctx.host.notes.length, 1)
    assert.ok(ctx.host.notes[0].body.includes('疑问'))
    assert.ok(!ctx.host.notes[0].body.includes('→ Reviewer'))
    assert.equal(await readFile(join(ctx.root, filePath), 'utf8'), original)
  }))
