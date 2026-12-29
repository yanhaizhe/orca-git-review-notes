import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { createNativeBridge } from '../src/native-bridge'
import { importNativeNotes, nativeKey, type ImportContext, type NativePreferences } from '../src/native-notes'
import { parseNativeWorkspace, type NativeNote } from '../src/native-runtime'
import {
  addReplyToThread, deleteThreadFromDisk, getThreadFilePath, readAllThreadsFromDisk,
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

async function fixture(run: (ctx: ImportContext, prefs: NativePreferences) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'orca-native-notes-'))
  const dir = '.orca-reviews'
  try {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, filePath), original, 'utf8')
    await run({
      workspaceId: 'ws-test', root, dir,
      getAuthor: () => Promise.resolve({ author, headCommit: 'abcd' }),
      checkActive: () => Promise.resolve()
    }, { since: Date.now() - 10, dir, importedIds: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function snapshot(notes: NativeNote[]) {
  return Object.freeze({ id: 'demo', notes: Object.freeze(notes.map(n => Object.freeze(n))) })
}

test('CLI responses are bound to the exact local worktree and expose only Markdown on its modified side', () => {
  const root = '/tmp/project'
  const id = 'repo::' + root
  const accepted = note('a', '/git public', { worktreeId: id })
  const worktree = {
    id, path: root, hostId: 'local', comment: 'unrelated',
    diffComments: [accepted, note('b', '/git other'),
      { ...accepted, id: 'c', source: 'diff' }, { ...accepted, id: 'd', side: 'original' }]
  }
  const frame = (changes: Record<string, unknown>, ok = true) =>
    JSON.stringify({ ok, result: { worktree: { ...worktree, ...changes } } })
  assert.deepEqual(parseNativeWorkspace(frame({}), root), { id, notes: [accepted] })
  assert.throws(() => parseNativeWorkspace(frame({ hostId: 'ssh:remote' }), root))
  assert.throws(() => parseNativeWorkspace(frame({ path: root + '-other' }), root))
  assert.throws(() => parseNativeWorkspace(frame({ id: id + '-other' }), root))
  assert.throws(() => parseNativeWorkspace(frame({}, false), root))
})

test('malformed CLI responses and ambiguous note IDs fail closed', () => {
  const root = '/tmp/repo'
  const id = 'demo::' + root
  const n = note('a', '/git one', { worktreeId: id })
  for (const diffComments of [false, [n, n], [{ ...n, body: 1 }], [{ ...n, lineNumber: 0 }],
    [{ ...n, selectedText: 3 }], [{ ...n, startLine: 4 }], [{ ...n, createdAt: 'yesterday' }]]) {
    const response = { ok: true, result: { worktree: { id, path: root, hostId: 'local', diffComments } } }
    assert.throws(() => parseNativeWorkspace(JSON.stringify(response), root))
  }
  assert.throws(() => parseNativeWorkspace('bad json', root))
  assert.throws(() => parseNativeWorkspace('{}', root))
})

test('only new, unsent /git notes are imported with a complete anchor and original files stay intact', () =>
  fixture(async (ctx, prefs) => {
    const host = snapshot([
      note('a', 'private reminder'), note('b', '/git old note', { createdAt: 5 }),
      note('c', '/git code', { source: 'diff' }), note('d', '/git other', { worktreeId: 'other' }),
      note('e', '/git original', { side: 'original' }), note('f', 'prefix /git not a command'),
      note('g', '/github issue'), note('h', '/git '), note('i', '/git sent', { sentAt: Date.now() }),
      note('j', '/git future', { createdAt: Date.now() + 86400000 }),
      note('k', '/git not markdown', { filePath: 'app.ts' }),
      note('l', '/GIT uppercase'), note('m', '/git\ttab'), note('n', ' /git example'),
      note('grn:v1:original-id', '/git legacy edited card'), note('first', '/git verify the deadline')
    ])
    const before = JSON.stringify(host)
    const result = await importNativeNotes(ctx, host, prefs)
    const threads = await readAllThreadsFromDisk(ctx.root)
    assert.equal(threads.length, 1)
    const [thread] = threads
    assert.deepEqual(result, { importedIds: [thread.id], skippedImports: [] })
    assert.equal(thread.body, 'verify the deadline')
    assert.equal(thread.anchor.exact, 'important passage')
    assert.equal(thread.anchor.startLine, 3)
    assert.equal(thread.anchor.startColumn, 5)
    assert.ok(thread.anchor.prefix?.includes('The '))
    assert.equal(thread.anchor.suffix, '.\n')
    assert.equal(thread.anchor.baseCommit, 'abcd')
    assert.equal(thread.filePath, filePath)
    assert.equal(JSON.stringify(host), before)
    assert.equal(await readFile(join(ctx.root, filePath), 'utf8'), original)
  }))

test('full-width space, newline and CRLF are explicit /git separators', () =>
  fixture(async (ctx, prefs) => {
    const host = snapshot([
      note('fw', '/git　中文全角空格'), note('nl', '/git\n多行批注内容'), note('cr', '/git\r\nmore\ntext')
    ])
    await importNativeNotes(ctx, host, prefs)
    const threads = await readAllThreadsFromDisk(ctx.root)
    assert.deepEqual(threads.map(t => t.body).sort(), ['中文全角空格', '多行批注内容', 'more\ntext'].sort())
  }))

test('two workers importing the same note concurrently never duplicate a discussion', () =>
  fixture(async (ctx, prefs) => {
    const host = snapshot([note('one', '/git review me')])
    const [a, b] = await Promise.all([importNativeNotes(ctx, host, prefs), importNativeNotes(ctx, host, prefs)])
    assert.deepEqual(a, b)
    assert.equal(a.importedIds.length, 1)
    assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 1)
  }))

test('Git replies, resolution and triage survive a retry with a locally edited or removed original', () =>
  fixture(async (ctx, prefs) => {
    const first = snapshot([note('one', '/git initial')])
    const result = await importNativeNotes(ctx, first, prefs)
    const [thread] = await readAllThreadsFromDisk(ctx.root)
    const reply = addReplyToThread(updateThreadBody(thread, 'sidebar edit'), { author, body: 'answer' })
    const assigned = setTriage(reply.thread, { name: 'Owner' }, 'blocker', author)
    const updated = transitionThreadStatus(assigned, 'resolved', author)
    await writeThreadToDisk(ctx.root, updated)
    const disk = getThreadFilePath(ctx.root, thread.id)
    const before = await readFile(disk, 'utf8')
    const local = snapshot([note('one', '/git private change')])
    // Simulate a crash before recording the receipt in local plugin storage.
    assert.deepEqual(await importNativeNotes(ctx, local, prefs), result)
    await importNativeNotes(ctx, snapshot([]), { ...prefs, importedIds: result.importedIds })
    assert.equal(await readFile(disk, 'utf8'), before)
    assert.equal(first.notes[0].body, '/git initial')
    assert.equal(local.notes[0].body, '/git private change')
  }))

test('a deleted discussion is never recreated by a retained or edited native note', () =>
  fixture(async (ctx, prefs) => {
    const host = snapshot([note('one', '/git initial')])
    const { importedIds } = await importNativeNotes(ctx, host, prefs)
    await deleteThreadFromDisk(ctx.root, importedIds[0])
    await importNativeNotes(ctx, host, { ...prefs, importedIds })
    await importNativeNotes(ctx, snapshot([note('one', '/git now different')]), { ...prefs, importedIds })
    assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
    assert.equal(host.notes[0].body, '/git initial')
  }))

test('stale workspace or storage scope cannot insert a review file, even after waiting for the lock', () =>
  fixture(async (ctx, prefs) => {
    let checks = 0
    const host = snapshot([note('incoming', '/git wrong workspace')])
    await assert.rejects(importNativeNotes({ ...ctx, dir: 'other' }, host, prefs))
    const checkActive = () => ++checks >= 2 ? Promise.reject(new Error('workspace changed')) : Promise.resolve()
    await assert.rejects(importNativeNotes({ ...ctx, checkActive }, host, prefs))
    assert.ok(checks >= 2)
    assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
  }))

test('symlinks cannot redirect /git imports to a source document or a different review folder', () =>
  fixture(async (ctx, prefs) => {
    if (process.platform === 'win32') return
    await symlink(join(ctx.root, filePath), join(ctx.root, 'linked.md'))
    const link = snapshot([note('link', '/git linked', { filePath: 'linked.md' })])
    const skipped = await importNativeNotes(ctx, link, prefs)
    assert.deepEqual(skipped.skippedImports, [{ filePath: 'linked.md', reason: 'symlink' }])
    const host = snapshot([note('one', '/git content')])
    await symlink(join(ctx.root, 'docs'), join(ctx.root, ctx.dir))
    assert.deepEqual((await importNativeNotes(ctx, host, prefs)).skippedImports, [{ filePath, reason: 'cannotSave' }])
    await rm(join(ctx.root, ctx.dir))
    const { importedIds } = await importNativeNotes(ctx, host, prefs)
    const path = getThreadFilePath(ctx.root, importedIds[0])
    await rm(path)
    await symlink(join(ctx.root, filePath), path)
    assert.deepEqual((await importNativeNotes(ctx, host, prefs)).skippedImports, [{ filePath, reason: 'cannotSave' }])
    assert.equal(await readFile(join(ctx.root, filePath), 'utf8'), original)
  }))

test('unsafe paths and large documents are skipped while a missing source can be retried', () =>
  fixture(async (ctx, prefs) => {
    await writeFile(join(ctx.root, 'large.md'), 'a'.repeat(2 * 1024 * 1024 + 1), 'utf8')
    const host = snapshot(['../a.md', '/etc/notes.md', '.git/config.md', ctx.dir + '/copy.md', 'large.md', 'missing.md']
      .map((path, index) => note('case-' + index, '/git test', { filePath: path })))
    const result = await importNativeNotes(ctx, host, prefs)
    assert.deepEqual(result.importedIds, [])
    assert.deepEqual(result.skippedImports.map(item => item.reason),
      ['invalidPath', 'invalidPath', 'invalidPath', 'invalidPath', 'tooLarge', 'unreadable'])
    await writeFile(join(ctx.root, 'missing.md'), original, 'utf8')
    const retry = await importNativeNotes(ctx, host, prefs)
    assert.equal(retry.importedIds.length, 1)
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].filePath, 'missing.md')
  }))

test('a conflicting discussion never gets overwritten and does not block other imports', () =>
  fixture(async (ctx, prefs) => {
    const first = note('one', '/git first')
    const result = await importNativeNotes(ctx, snapshot([first]), prefs)
    const path = getThreadFilePath(ctx.root, result.importedIds[0])
    await writeFile(path, 'conflicted', 'utf8')
    const retry = await importNativeNotes(ctx, snapshot([first, note('two', '/git second')]), prefs)
    assert.deepEqual(retry.skippedImports, [{ filePath, reason: 'cannotSave' }])
    assert.equal(retry.importedIds.length, 1)
    assert.equal(await readFile(path, 'utf8'), 'conflicted')
    assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, 'second')
  }))

function mockImport(ctx: ImportContext) {
  const values = new Map<string, JsonValue>()
  const changes: boolean[] = []
  const state = { active: ctx as ImportContext | null, notes: [] as NativeNote[], offline: false, reads: 0 }
  function start() {
    return createNativeBridge({
      storage: memoryStorage(values),
      current: () => Promise.resolve(state.active),
      connect: root => {
        assert.equal(root, ctx.root)
        state.reads++
        if (state.offline) return Promise.reject(new Error('private error data'))
        return Promise.resolve(snapshot(state.notes))
      },
      serialize: run => run(),
      onChange: imported => changes.push(imported)
    })
  }
  return { values, changes, state, start }
}

test('legacy two-way preferences, interrupted cleanup and malformed state never opt in to CLI reads', () =>
  fixture(async ctx => {
    const { state, start, values } = mockImport(ctx)
    const key = nativeKey(ctx)
    const oldKey = key.replace('native-import-v1-', 'rich-v1-')
    assert.ok(oldKey !== key)
    const legacy = { since: 1, dir: ctx.dir, displayed: [] }
    values.set(oldKey, legacy)
    const bridge = start()
    try {
      const invalid: JsonValue[] = [null, legacy, { ...legacy, cleanupPending: true },
        { since: 1, dir: ctx.dir, importedIds: ['invalid'] }]
      for (const value of invalid) {
        values.set(key, value)
        assert.equal((await bridge.status(ctx)).enabled, false)
        await bridge.refresh()
      }
      assert.equal(state.reads, 0)
      assert.equal(values.get(oldKey), legacy)
    } finally {
      bridge.close()
    }
  }))

test('read-only import starts with fresh consent, keeps personal notes private and stores only local IDs', () =>
  fixture(async ctx => {
    const { state, start, values, changes } = mockImport(ctx)
    const bridge = start()
    try {
      state.notes = [note('old', '/git before consent', { createdAt: 2 })]
      await bridge.refresh()
      assert.equal(state.reads, 0)
      assert.deepEqual(await bridge.set(ctx, true), { enabled: true, imported: 0 })
      state.notes.push(note('private-id', 'local reminder'), note('shared-id', '/git for the team'))
      await bridge.refresh()
      assert.deepEqual(await bridge.status(ctx), { enabled: true, imported: 1 })
      const [thread] = await readAllThreadsFromDisk(ctx.root)
      assert.equal(thread.body, 'for the team')
      const saved = values.get(nativeKey(ctx)) as NativePreferences
      assert.deepEqual(saved, { since: saved.since, dir: ctx.dir, importedIds: [thread.id] })
      assert.ok(!JSON.stringify(saved).includes('shared-id'))
      assert.ok(!JSON.stringify(saved).includes('local reminder'))
      assert.deepEqual(changes, [false, true])
      await bridge.refresh()
      assert.deepEqual(changes, [false, true])
      assert.equal(state.notes[2].body, '/git for the team')
      assert.equal(state.notes.length, 3)
    } finally {
      bridge.close()
    }
  }))

test('turning off during an outage requires no CLI and never resumes after restart', () =>
  fixture(async ctx => {
    const { state, start, values } = mockImport(ctx)
    let bridge = start()
    try {
      await bridge.set(ctx, true)
      state.notes = [note('public', '/git initial')]
      await bridge.refresh()
      state.offline = true
      await bridge.refresh()
      assert.deepEqual(await bridge.status(ctx), { enabled: true, imported: 1, unavailable: true })
      const before = state.reads
      assert.deepEqual(await bridge.set(ctx, false), { enabled: false, imported: 0 })
      assert.equal(values.size, 0)
      bridge.close()
      state.offline = false
      state.notes.push(note('new', '/git while off'))
      bridge = start()
      await bridge.refresh()
      assert.equal(state.reads, before)
      assert.equal(state.notes.length, 2)
      assert.equal((await readAllThreadsFromDisk(ctx.root)).length, 1)
    } finally {
      bridge.close()
    }
  }))

test('restart, notes edited on either side and Git deletion do not replay a processed ID', () =>
  fixture(async ctx => {
    const { state, start } = mockImport(ctx)
    let bridge = start()
    try {
      await bridge.set(ctx, true)
      state.notes = [note('public', '/git initial')]
      await bridge.refresh()
      const [thread] = await readAllThreadsFromDisk(ctx.root)
      await deleteThreadFromDisk(ctx.root, thread.id)
      bridge.close()
      bridge = start()
      state.notes = [note('public', '/git changed locally')]
      await bridge.refresh()
      assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
      state.notes = []
      await bridge.refresh()
      state.notes = [note('public', '/git back'), note('second', '/git new subject')]
      await bridge.refresh()
      assert.deepEqual((await readAllThreadsFromDisk(ctx.root)).map(th => th.body), ['new subject'])
      assert.deepEqual(await bridge.status(ctx), { enabled: true, imported: 2 })
    } finally {
      bridge.close()
    }
  }))

test('unavailable CLI on first enable leaves no authorization or private error details', () =>
  fixture(async ctx => {
    const { state, start, values } = mockImport(ctx)
    state.offline = true
    const bridge = start()
    try {
      const error = await bridge.set(ctx, true)
      assert.deepEqual(error, { enabled: false, imported: 0, unavailable: true })
      assert.equal(values.size, 0)
      state.offline = false
      await bridge.refresh()
      assert.equal(state.reads, 1)
      assert.equal((await bridge.set(ctx, true)).enabled, true)
      assert.equal(state.reads, 2)
    } finally {
      bridge.close()
    }
  }))

test('a different workspace, a missing workspace and a changed storage directory never read native notes', () =>
  fixture(async ctx => {
    const { state, start, values } = mockImport(ctx)
    const bridge = start()
    try {
      await bridge.set(ctx, true)
      state.active = { ...ctx, workspaceId: 'other' }
      assert.equal((await bridge.status(state.active)).enabled, false)
      await bridge.refresh()
      state.active = null
      await bridge.refresh()
      state.active = { ...ctx, dir: 'docs/reviews' }
      assert.equal((await bridge.status(state.active)).disabledReason, 'storageDirChanged')
      await bridge.refresh()
      assert.equal((await bridge.status(state.active)).disabledReason, 'storageDirChanged')
      assert.equal(values.size, 0)
      state.active = ctx
      await bridge.refresh()
      assert.equal(state.reads, 1)
      assert.equal((await bridge.status(ctx)).enabled, false)
    } finally {
      bridge.close()
    }
  }))

test('changing workspaces while the CLI is reading revokes the in-flight import', () =>
  fixture(async ctx => {
    const values = new Map<string, JsonValue>()
    const prefs = { since: 1, dir: ctx.dir, importedIds: [] }
    values.set(nativeKey(ctx), prefs)
    let active = true
    const bridge = createNativeBridge({
      storage: memoryStorage(values),
      current: () => Promise.resolve({
        ...ctx, checkActive: () => active ? Promise.resolve() : Promise.reject(new Error('changed'))
      }),
      connect: () => {
        active = false
        return Promise.resolve(snapshot([note('late', '/git wrong target')]))
      },
      serialize: run => run(), onChange() {}
    })
    try {
      await bridge.refresh()
      assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
      assert.deepEqual(values.get(nativeKey(ctx)), prefs)
    } finally {
      bridge.close()
    }
  }))

test('a failed read retries on refresh and clears skipped warnings without persisting note contents', () =>
  fixture(async ctx => {
    const { state, start, values } = mockImport(ctx)
    const bridge = start()
    try {
      await bridge.set(ctx, true)
      state.offline = true
      await bridge.refresh()
      assert.equal((await bridge.status(ctx)).unavailable, true)
      state.offline = false
      state.notes = [note('missing', '/git not yet ready', { filePath: 'soon.md' })]
      await bridge.refresh()
      assert.deepEqual(await bridge.status(ctx), {
        enabled: true, imported: 0, skippedImports: [{ filePath: 'soon.md', reason: 'unreadable' }]
      })
      assert.equal(JSON.stringify([...values.values()]).includes('not yet ready'), false)
      await writeFile(join(ctx.root, 'soon.md'), original, 'utf8')
      await bridge.refresh()
      assert.deepEqual(await bridge.status(ctx), { enabled: true, imported: 1 })
      assert.equal((await readAllThreadsFromDisk(ctx.root))[0].body, 'not yet ready')
    } finally {
      bridge.close()
    }
  }))

test('deactivation during the first CLI read never persists consent or schedules more reads', () =>
  fixture(async ctx => {
    const values = new Map<string, JsonValue>()
    let reads = 0
    const bridge = createNativeBridge({
      storage: memoryStorage(values), current: () => Promise.resolve(ctx),
      connect: () => {
        reads++
        bridge.close()
        return Promise.resolve(snapshot([note('incoming', '/git stopped')]))
      },
      serialize: run => run(), onChange() {}
    })
    try {
      assert.equal((await bridge.set(ctx, true)).enabled, false)
      await bridge.refresh()
      assert.equal(reads, 1)
      assert.equal(values.size, 0)
      assert.deepEqual(await readAllThreadsFromDisk(ctx.root), [])
    } finally {
      bridge.close()
    }
  }))
