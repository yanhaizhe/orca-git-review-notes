import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  createThreadRecord,
  readAllThreadsFromDisk,
  readThreadFromDisk,
  writeThreadToDisk
} from '../src/store'
import * as workerModule from '../src/worker'

const target = { workspaceId: 'local-1' }
const context = { ...target, branch: 'main', displayName: 'demo', terminals: [] }
const note = {
  ...target,
  filePath: 'docs/demo.md',
  anchor: { exact: 'demo', startLine: 1, endLine: 1 },
  body: 'Review this section'
}

function makeHost(root: string, storageDir: string) {
  return mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'settings:own', 'storage:own'],
    settings: { storageDir, authorName: 'Author', authorEmail: 'author@example.com', language: 'en' },
    results: {
      'workspace.readContext': context,
      'workspace.list': {
        workspaces: [
          { id: 'local-1', name: 'demo', path: root, hostId: 'local', branch: 'main', kind: 'worktree' },
          { id: 'remote', name: 'demo', path: '/remote', hostId: 'ssh:demo', branch: 'main', kind: 'worktree' }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true },
      'editor.open': { opened: true }
    }
  })
}

function start(host: ReturnType<typeof makeHost>) {
  return mountWorker(workerModule, { host, events: ['workspace.changed'], commands: ['gitReviewNotes.refresh'] })
}

async function withWorkspace(
  run: (root: string, worker: Awaited<ReturnType<typeof start>>) => Promise<void>,
  storage = '.orca-reviews'
) {
  const root = await mkdtemp(join(tmpdir(), 'review-notes-collab-'))
  try {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, note.filePath), 'demo', 'utf8')
    const worker = await start(makeHost(root, storage))
    try {
      await run(root, worker)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('independent workers preserve simultaneous replies, edits, status and deletions', () =>
  withWorkspace(async (root, worker) => {
    const other = await start(makeHost(root, '.orca-reviews'))
    try {
      const { thread } = await worker.request('notes.createThread', note)
      const scope = { ...target, threadId: thread.id }
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? worker : other).request('notes.addReply', { ...scope, body: 'reply ' + i })
      ))
      const ids = results.map((r) => r.replyId)
      const before = await readThreadFromDisk(root, thread.id)
      assert.ok(before)
      assert.deepEqual(before.replies.map((r) => r.id).sort(), [...ids].sort())
      await Promise.all([
        worker.request('notes.deleteReply', { ...scope, replyId: ids[0] }),
        other.request('notes.setStatus', { ...scope, status: 'resolved' }),
        worker.request('notes.updateThread', { ...scope, body: 'New title' }),
        other.request('notes.updateReply', { ...scope, replyId: ids[1], body: 'Edited' })
      ])
      await writeThreadToDisk(root, before)
      const saved = await readThreadFromDisk(root, thread.id)
      assert.ok(saved)
      assert.equal(saved.replies.length, 11)
      assert.equal(saved.replies.some((r) => r.id === ids[0]), false)
      assert.equal(saved.replies.find((r) => r.id === ids[1])?.body, 'Edited')
      assert.equal(saved.body, 'New title')
      assert.equal(saved.status, 'resolved')
      await assert.rejects(worker.request('notes.addReply', { ...scope, parentId: ids[0], body: 'stale' }))
      assert.deepEqual(await readdir(join(root, '.orca-reviews/threads')), [thread.id + '.json'])
      await worker.request('notes.deleteThread', scope)
      await assert.rejects(other.request('notes.addReply', { ...scope, body: 'stale' }))
      assert.deepEqual(await readAllThreadsFromDisk(root), [])
    } finally {
      await other.deactivate()
    }
  }))

test('remote, missing, stale and ambiguous workspaces cannot write into another local repo', () =>
  withWorkspace(async (root, worker) => {
    const { host } = worker
    for (const ctx of [null, { ...context, workspaceId: 'remote' }, { ...context, workspaceId: 'unknown' }]) {
      host.respond('workspace.readContext', ctx)
      assert.equal((await worker.request('notes.getSnapshot', {})).workspacePath, null)
      await assert.rejects(worker.request('notes.createThread', note))
    }
    host.respond('workspace.readContext', context)
    await assert.rejects(worker.request('notes.createThread', { ...note, workspaceId: 'old' }))
    await assert.rejects(worker.request('notes.createThread', { ...note, storageDir: 'other' }))
    await assert.rejects(worker.request('notes.openDocument', { ...note, workspaceId: 'old' }))
    assert.equal(host.callsOf('editor.open').length, 0)
    assert.deepEqual(await readAllThreadsFromDisk(root), [])
  }))

test('nested storage only excludes its own subtree and invalid files are reported and preserved', () =>
  withWorkspace(async (root, worker) => {
    const storage = join(root, 'docs/reviews')
    const dir = join(storage, 'threads')
    await mkdir(dir, { recursive: true })
    await writeFile(join(storage, 'skip.md'), 'demo', 'utf8')
    const { thread } = await worker.request('notes.createThread', note)
    const conflict = '<<<<<<< HEAD\n{\n=======\n}'
    await writeFile(join(dir, 'broken.json'), conflict, 'utf8')
    await writeFile(join(dir, 'future.json'), '{"schemaVersion":2}', 'utf8')
    await writeFile(join(dir, 'wrong.json'), JSON.stringify(thread), 'utf8')
    const snap = await worker.request('notes.getSnapshot', {})
    assert.deepEqual(snap.markdownFiles.map((f) => f.relativePath), [note.filePath])
    assert.equal(snap.counts.open, 1)
    assert.deepEqual(snap.issues.map((i) => i.reason), ['invalidJson', 'unsupportedVersion', 'invalidThread'])
    assert.equal(snap.issues[0].path, 'docs/reviews/threads/broken.json')
    const doc = await worker.request('notes.resolveDocument', { text: 'demo', sha256: '' })
    assert.equal(doc.matchedPath, note.filePath)
    assert.deepEqual(doc.issues, snap.issues)
    await assert.rejects(worker.request('notes.deleteThread', { ...target, threadId: 'broken' }))
    await assert.rejects(writeThreadToDisk(root, { ...thread, id: 'broken' }, 'docs/reviews'))
    assert.equal(await readFile(join(dir, 'broken.json'), 'utf8'), conflict)
  }, 'docs/reviews'))

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 4000
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(check(), 'Expected file change was not observed')
}

test('watches first pull, an external write just after a local save, and directory replacement', () =>
  withWorkspace(async (root, worker) => {
    await worker.request('notes.getSnapshot', {})
    const latest = () => (worker.host.callsOf('statusBar.update').at(-1) as { text: string })?.text
    const external = () => writeThreadToDisk(root, createThreadRecord({ ...note, author: { name: 'Bob' } }))
    await external()
    await waitUntil(() => latest() === 'Notes 1')
    await worker.request('notes.createThread', note)
    await external()
    await waitUntil(() => latest() === 'Notes 3')
    await rm(join(root, '.orca-reviews'), { recursive: true, force: true })
    await waitUntil(() => latest() === 'Notes 0')
    await external()
    await waitUntil(() => latest() === 'Notes 1')
    assert.ok(worker.posts.some((p) => p.event === 'notes.changed' && (p.payload as { reason?: string })?.reason === 'external'))
  }))

test('panel-open hints resolve duplicates and an established binding is scoped to its workspace', () =>
  withWorkspace(async (root, worker) => {
    await writeFile(join(root, 'duplicate.md'), 'demo', 'utf8')
    const doc = { text: 'demo', sha256: '' }
    const resolve = (input: typeof doc & { workspaceId?: string; preferredPath?: string }) =>
      worker.request('notes.resolveDocument', input)
    assert.equal((await resolve(doc)).matchedPath, null)
    await worker.request('notes.openDocument', { ...target, filePath: note.filePath, threadId: 'demo-1' })
    const initial = await resolve(doc)
    assert.equal(initial.matchedPath, note.filePath)
    assert.equal(initial.focusThreadId, 'demo-1')
    const bound = { ...doc, ...target, preferredPath: note.filePath }
    assert.equal((await resolve(bound)).matchedPath, note.filePath)
    assert.equal((await resolve({ ...bound, workspaceId: 'another' })).matchedPath, null)
  }))

test('a new reply invalidates an earlier deletion confirmation', () =>
  withWorkspace(async (root, worker) => {
    const { thread } = await worker.request('notes.createThread', note)
    const scope = { ...target, threadId: thread.id }
    const { replyId } = await worker.request('notes.addReply', { ...scope, body: 'Please keep this' })
    const stale = { ...scope, expectedUpdatedAt: thread.updatedAt }
    await assert.rejects(worker.request('notes.deleteThread', stale))
    await assert.rejects(worker.request('notes.deleteReply', { ...stale, replyId }))
    const current = await readThreadFromDisk(root, thread.id)
    assert.ok(current)
    assert.equal(current.replies.length, 1)
    await worker.request('notes.deleteThread', { ...scope, expectedUpdatedAt: current.updatedAt })
    assert.equal(await readThreadFromDisk(root, thread.id), null)
  }))
