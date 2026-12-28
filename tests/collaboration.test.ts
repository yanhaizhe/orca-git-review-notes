import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  addReplyToThread,
  createThreadRecord,
  getThreadFilePath,
  serializeReviewThread,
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

function makeHost(root: string, storageDir: string, omitAuthorEmail = false) {
  return mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'settings:own', 'storage:own'],
    settings: { storageDir, omitAuthorEmail, authorName: 'Author', authorEmail: 'author@example.com', language: 'en' },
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
      await assert.rejects(worker.request('notes.setNativeReview', { ...target, storageDir: '.orca-reviews', enabled: true }))
    }
    host.respond('workspace.readContext', context)
    await assert.rejects(worker.request('notes.createThread', { ...note, workspaceId: 'old' }))
    await assert.rejects(worker.request('notes.createThread', { ...note, storageDir: 'other' }))
    await assert.rejects(worker.request('notes.openDocument', { ...note, workspaceId: 'old' }))
    await assert.rejects(worker.request('notes.setNativeReview', { ...target, storageDir: 'stale-dir', enabled: true }))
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
    const conflict = '<<<<<<< HEAD\n{\n=======\n}\n>>>>>>> branch\n'
    await writeFile(join(dir, 'broken.json'), conflict, 'utf8')
    await writeFile(join(dir, 'future.json'), '{"schemaVersion":999}', 'utf8')
    await writeFile(join(dir, 'wrong.json'), JSON.stringify(thread), 'utf8')
    const snap = await worker.request('notes.getSnapshot', {})
    assert.deepEqual(snap.markdownFiles.map((f) => f.relativePath), [note.filePath])
    assert.equal(snap.counts.open, 1)
    assert.deepEqual(snap.issues.map((i) => i.reason), ['invalidJson', 'unsupportedVersion', 'invalidThread'])
    assert.equal(snap.issues[0].path, 'docs/reviews/threads/broken.json')
    assert.equal(snap.issues[0].conflict, true)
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

test('writers check just the edited field under the lock, preserving unrelated replies', () =>
  withWorkspace(async (root, worker) => {
    const other = await start(makeHost(root, '.orca-reviews'))
    try {
      const { thread } = await worker.request('notes.createThread', note)
      const scope = { ...target, threadId: thread.id, branch: 'main' }
      const { replyId } = await other.request('notes.addReply', { ...scope, body: 'Original reply' })
      const titles = await Promise.allSettled([worker, other].map((client, i) =>
        client.request('notes.updateThread', { ...scope, expectedBody: note.body, body: 'Title ' + i })
      ))
      assert.equal(titles.filter(t => t.status === 'fulfilled').length, 1)
      const replies = await Promise.allSettled([worker, other].map((client, i) =>
        client.request('notes.updateReply', { ...scope, replyId, expectedBody: 'Original reply', body: 'Edit ' + i })
      ))
      assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1)
      const current = await readThreadFromDisk(root, thread.id)
      assert.equal(current?.body, 'Title ' + titles.findIndex(t => t.status === 'fulfilled'))
      assert.equal(current?.replies[0].body, 'Edit ' + replies.findIndex(r => r.status === 'fulfilled'))
      await assert.rejects(worker.request('notes.updateThread', {
        ...scope, expectedBody: current?.body, body: 'Other branch', branch: 'feature'
      }))
      assert.deepEqual(await readThreadFromDisk(root, thread.id), current)
    } finally {
      await other.deactivate()
    }
  }))

test('reply-and-resolve is one idempotent write, even across workers, reopen and deletion', () =>
  withWorkspace(async (root, worker) => {
    const other = await start(makeHost(root, '.orca-reviews'))
    try {
      const { thread } = await worker.request('notes.createThread', note)
      const scope = { ...target, threadId: thread.id }
      const command = { ...scope, body: 'Ready to merge', resolve: true, requestId: 'req_same_action' }
      await assert.rejects(worker.request('notes.addReply', { ...command, parentId: 'missing' }))
      assert.deepEqual(await readThreadFromDisk(root, thread.id), thread)
      const [first, retry] = await Promise.all([worker, other].map(client => client.request('notes.addReply', command)))
      assert.equal(first.replyId, retry.replyId)
      assert.deepEqual(first.thread, retry.thread)
      assert.equal(first.thread.status, 'resolved')
      assert.equal(first.thread.replies.length, 1)
      assert.equal(first.thread.statusHistory.length, 2)
      assert.equal(first.thread.statusHistory[1].replyId, first.replyId)
      assert.equal(first.thread.statusHistory[1].note, command.body)
      const reopened = await other.request('notes.setStatus', { ...scope, status: 'open', note: 'New concern' })
      const later = await worker.request('notes.addReply', command)
      assert.deepEqual(later.thread, reopened.thread)
      await assert.rejects(worker.request('notes.addReply', { ...command, body: 'Different content' }))
      const edited = await other.request('notes.updateReply', { ...scope, replyId: first.replyId, body: 'Revised' })
      assert.equal(edited.thread.statusHistory[1].note, 'Revised')
      const result = await worker.request('notes.deleteReply', { ...scope, replyId: first.replyId })
      assert.equal(result.thread.statusHistory[1].note, undefined)
      assert.equal(result.thread.statusHistory[2].note, 'New concern')
      await assert.rejects(other.request('notes.addReply', command))
      assert.deepEqual(await readThreadFromDisk(root, thread.id), result.thread)
    } finally {
      await other.deactivate()
    }
  }))

test('rendered quotes relocate consistently on refresh and export without changing the JSON', () =>
  withWorkspace(async (root, worker) => {
    const file = join(root, note.filePath)
    const exact = 'Read this section'
    const source = 'Read **this** section'
    await writeFile(file, source, 'utf8')
    const { thread } = await worker.request('notes.createThread', {
      ...note, anchor: { ...note.anchor, exact }
    })
    assert.equal(thread.anchor.startColumn, 1)
    assert.equal(thread.anchor.exact, exact)
    const path = join(root, '.orca-reviews/threads', thread.id + '.json')
    const before = await readFile(path, 'utf8')
    await writeFile(file, '# Title\n\n' + source, 'utf8')
    const snapshot = await worker.request('notes.getSnapshot', { rescan: true })
    assert.equal(snapshot.threads[0].currentLocation?.startLine, 3)
    assert.ok((await worker.request('notes.exportSummary', target)).markdown.includes('**L3**'))
    await writeFile(file, 'New content', 'utf8')
    const changed = await worker.request('notes.getSnapshot', { rescan: true })
    assert.equal(changed.threads[0].currentLocation?.confidence, 'orphaned')
    assert.equal(await readFile(path, 'utf8'), before)
    await rm(file)
    await assert.rejects(worker.request('notes.createThread', { ...note, anchor: { ...note.anchor, exact: '' } }))
    assert.equal((await readAllThreadsFromDisk(root)).length, 1)
  }))


test('real Git conflicts stay unmerged until staged, including nested workspaces and ignored notes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-notes-integration-'))
  const folder = join(root, 'nested project')
  const storageDir = '.review notes'
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=' + join(root, 'no-hooks'),
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'merge.conflictStyle=diff3', '-c', 'rerere.enabled=false',
    ...args
  ], { cwd: root })).stdout
  try {
    await git('init', '-q', '-b', 'main')
    await mkdir(join(folder, 'docs'), { recursive: true })
    await writeFile(join(folder, note.filePath), 'demo', 'utf8')
    const worker = await start(makeHost(folder, storageDir))
    try {
      const { thread } = await worker.request('notes.createThread', note)
      const path = getThreadFilePath(folder, thread.id, storageDir)
      const state = async () => (await worker.request('notes.getSnapshot', {})).gitStatusByThread?.[thread.id]
      assert.equal(await state(), 'untracked')
      await git('add', '--', path)
      assert.equal(await state(), 'staged')
      await git('commit', '-qm', 'Base review')
      const addOnBranch = async (body: string, offset: number) => {
        const edited = addReplyToThread(thread, {
          author: { name: body }, body, now: new Date(Date.parse(thread.updatedAt) + offset)
        }).thread
        await writeFile(path, serializeReviewThread(edited), 'utf8')
        assert.equal(await state(), 'modified')
        await git('add', '--', path)
        await git('commit', '-qm', body)
      }
      await git('switch', '-qc', 'peer')
      await addOnBranch('Peer reply', 3000)
      await git('switch', '-q', 'main')
      await addOnBranch('Local reply', 1000)
      await assert.rejects(git('merge', '--no-edit', 'peer'))
      assert.equal(await state(), 'unmerged')
      const snapshot = await worker.request('notes.getSnapshot', {})
      const issue = snapshot.issues.find(i => i.conflict)!
      const scope = { ...target, path: issue.path, storageDir, branch: 'main' }
      const preview = await worker.request('notes.previewConflict', scope)
      assert.deepEqual(preview.thread.replies.map(r => r.body), ['Local reply', 'Peer reply'])
      assert.ok((await readFile(path, 'utf8')).includes('<<<<<<<'))
      await worker.request('notes.resolveConflict', { ...scope, expectedVersion: preview.version })
      assert.ok(!(await readFile(path, 'utf8')).includes('<<<<<<<'))
      assert.equal(await state(), 'unmerged')
      assert.ok((await git('status', '--porcelain', '--', path)).startsWith('UU '))
      await git('add', '--', path)
      assert.equal(await state(), 'staged')
      await git('commit', '-qm', 'Reviewed merge')
      assert.equal(await state(), undefined)
      await worker.request('notes.deleteThread', { ...target, threadId: thread.id })
      assert.equal(await state(), 'deleted')
      await writeFile(join(folder, '.gitignore'), storageDir + '/\n', 'utf8')
      const ignored = await worker.request('notes.createThread', note)
      const changes = (await worker.request('notes.getSnapshot', {})).gitStatusByThread
      assert.equal(changes?.[ignored.thread.id], 'ignored')
      assert.equal(changes?.[thread.id], 'deleted')
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('a branch switch between opening a request and committing leaves no partial reply or temporary file', () =>
  withWorkspace(async (root, worker) => {
    const { thread } = await worker.request('notes.createThread', note)
    const filename = getThreadFilePath(root, thread.id)
    const raw = await readFile(filename, 'utf8')
    let reads = 0
    worker.host.respond('workspace.readContext', () => (++reads === 1 ? context : { ...context, branch: 'peer' }))
    await assert.rejects(worker.request('notes.addReply', {
      ...target, branch: 'main', threadId: thread.id, body: 'Only for main',
      requestId: 'req_main_only', resolve: true
    }))
    assert.ok(reads > 1)
    assert.equal(await readFile(filename, 'utf8'), raw)
    assert.deepEqual(await readdir(join(root, '.orca-reviews/threads')), [thread.id + '.json'])
  }))

test('source review handles rendering, ambiguous occurrences, moved text and stale manual confirmation', () =>
  withWorkspace(async (root, worker) => {
    const source = join(root, note.filePath)
    const original = 'See [the guide](docs/start.md) **now**.\nrepeat\nrepeat\n'
    await writeFile(source, original, 'utf8')
    const rendered = await worker.request('notes.createThread', {
      ...note, anchor: { exact: 'See the guide now.', startLine: 1, endLine: 1 }
    })
    const { thread } = await worker.request('notes.createThread', {
      ...note, anchor: { exact: 'repeat', startLine: 2, endLine: 2 }
    })
    const key = { ...target, threadId: thread.id }
    const path = getThreadFilePath(root, thread.id)
    const before = await readFile(path, 'utf8')
    const snap = await worker.request('notes.getSnapshot', {})
    assert.equal(snap.threads.find(th => th.id === rendered.thread.id)?.currentLocation?.confidence, 'normalized')
    assert.equal(snap.threads.find(th => th.id === thread.id)?.currentLocation?.confidence, 'ambiguous')
    const plan = await worker.request('notes.previewLocation', key)
    assert.deepEqual(plan.candidates.map(point => point.line), [2, 3])
    assert.ok(plan.context.includes('L2'))
    assert.equal(await readFile(path, 'utf8'), before)
    const choose = { ...target, ...plan, ...plan.candidates[1] }
    await writeFile(source, 'New first line\n' + original, 'utf8')
    await assert.rejects(worker.request('notes.reanchor', choose))
    assert.equal(await readFile(path, 'utf8'), before)
    await writeFile(source, original, 'utf8')
    await worker.request('notes.addReply', { ...key, body: 'Parallel reply' })
    await assert.rejects(worker.request('notes.reanchor', choose))
    const again = await worker.request('notes.previewLocation', key)
    const saved = await worker.request('notes.reanchor', { ...target, ...again, ...again.candidates[1] })
    assert.equal(saved.thread.schemaVersion, 2)
    assert.equal(saved.thread.anchor.startLine, 3)
    assert.equal(saved.thread.review?.anchorHistory?.[0].anchor.startLine, 2)
    assert.equal(saved.thread.replies.length, 1)
    assert.equal(await readFile(source, 'utf8'), original)
    const fresh = await worker.request('notes.previewLocation', key)
    assert.equal(fresh.current.confidence, 'exact')
    await writeFile(source, 'completely different\nfirst\nsecond\n', 'utf8')
    await assert.rejects(worker.request('notes.previewLocation', { ...key, lines: { start: 0, end: 6 } }))
    const custom = await worker.request('notes.previewLocation', { ...key, lines: { start: 2, end: 3 } })
    assert.equal(custom.current.confidence, 'orphaned')
    const result = await worker.request('notes.reanchor', { ...target, ...custom, ...custom.candidates[0] })
    assert.equal(result.thread.anchor.exact, 'first\nsecond')
    assert.equal(result.thread.review?.anchorHistory?.length, 2)
    const exported = await worker.request('notes.exportSummary', { ...target, filter: { location: 'reliable' } })
    assert.equal(exported.count, 1)
    assert.ok(exported.markdown.includes('**L2-L3**') && exported.markdown.includes(thread.id))
    assert.equal(await readFile(source, 'utf8'), 'completely different\nfirst\nsecond\n')
  }))

test('migration previews include quote matches, recheck under lock and allow retrying only one changed discussion', () =>
  withWorkspace(async (root, worker) => {
    const input = { ...target, fromFilePath: note.filePath, toFilePath: 'docs/renamed.md' }
    const dest = join(root, input.toFilePath)
    await writeFile(dest, '# Title\ndemo\n', 'utf8')
    const a = (await worker.request('notes.createThread', note)).thread
    const b = (await worker.request('notes.createThread', { ...note, anchor: { ...note.anchor, exact: 'absent' } })).thread
    const c = (await worker.request('notes.createThread', { ...note, anchor: { ...note.anchor, exact: '' } })).thread
    const preview = await worker.request('notes.previewMigration', input)
    assert.equal(preview.items.length, 3)
    assert.equal(preview.items.find(item => item.id === a.id)?.location.startLine, 2)
    assert.equal(preview.items.find(item => item.id === b.id)?.location.confidence, 'orphaned')
    assert.equal(preview.items.find(item => item.id === c.id)?.location.confidence, 'line-fallback')
    assert.equal((await readThreadFromDisk(root, a.id))?.schemaVersion, 1)
    await writeFile(dest, 'Other text', 'utf8')
    await assert.rejects(worker.request('notes.migrateFilePath', { ...input, ...preview }))
    await writeFile(dest, '# Title\ndemo\n', 'utf8')
    await worker.request('notes.updateThread', { ...target, threadId: b.id, body: 'Peer edit' })
    await worker.request('notes.deleteThread', { ...target, threadId: c.id })
    const outcome = await worker.request('notes.migrateFilePath', { ...input, ...preview })
    assert.equal(outcome.migrated, 1)
    assert.equal(outcome.results.find(item => item.id === b.id)?.status, 'skipped')
    assert.equal(outcome.results.find(item => item.id === c.id)?.status, 'failed')
    assert.equal((await readThreadFromDisk(root, a.id))?.review?.anchorHistory?.[0].filePath, note.filePath)
    const late = await worker.request('notes.createThread', note)
    const retry = await worker.request('notes.previewMigration', { ...input, threadId: b.id })
    assert.equal(retry.items.length, 1)
    assert.equal((await worker.request('notes.migrateFilePath', { ...input, ...retry })).migrated, 1)
    assert.equal((await readThreadFromDisk(root, b.id))?.body, 'Peer edit')
    assert.equal((await readThreadFromDisk(root, late.thread.id))?.filePath, note.filePath)
    assert.equal(await readFile(dest, 'utf8'), '# Title\ndemo\n')
  }))

test('document search reaches unlisted paths, nested documents and excludes the review directory', () =>
  withWorkspace(async (root, worker) => {
    const path = 'zz/a/b/c/d/e/f/g/h'
    await mkdir(join(root, path), { recursive: true })
    await writeFile(join(root, path, 'unique.markdown'), 'unique', 'utf8')
    for (let k = 0; k < 310; k++) await writeFile(join(root, 'file-' + k + '.md'), '1', 'utf8')
    const snap = await worker.request('notes.getSnapshot', {})
    assert.equal(snap.markdownFiles.length, 300)
    assert.equal(snap.scanTruncated, true)
    const found = await worker.request('notes.findDocuments', { ...target, query: 'H/UniQUE' })
    assert.deepEqual(found.files.map(f => f.relativePath), [path + '/unique.markdown'])
    assert.equal(found.truncated, false)
    await worker.request('notes.createThread', { ...note, filePath: found.files[0].relativePath })
  }))

test('staged and unstaged diffs are distinct for the same file and reviewing never alters the Git index', () =>
  withWorkspace(async (root, worker) => {
    const git = async (...args: string[]) => (await promisify(execFile)('git', [
      '-c', 'core.hooksPath=' + join(root, 'no-hooks'), '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid',
      '-c', 'commit.gpgsign=false', ...args
    ], { cwd: root })).stdout
    await git('init', '-q', '-b', 'main')
    const { thread } = await worker.request('notes.createThread', note)
    const key = { ...target, threadId: thread.id }
    assert.ok((await worker.request('notes.gitDiff', { ...key, staged: false })).text.includes(note.body))
    await git('add', '.')
    await git('commit', '-qm', 'base')
    await worker.request('notes.updateThread', { ...key, body: 'First change' })
    await git('add', '.')
    await worker.request('notes.updateThread', { ...key, body: 'Second change' })
    const before = await git('ls-files', '--stage')
    const { gitChanges } = await worker.request('notes.getSnapshot', {})
    assert.equal(gitChanges?.[0].code, 'MM')
    assert.ok(gitChanges?.[0].staged && gitChanges[0].unstaged)
    const staged = (await worker.request('notes.gitDiff', { ...key, staged: true })).text
    const unstaged = (await worker.request('notes.gitDiff', { ...key, staged: false })).text
    assert.ok(staged.includes('First change') && !staged.includes('Second change'))
    assert.ok(unstaged.includes('Second change'))
    await assert.rejects(worker.request('notes.gitDiff', { ...key, threadId: '../../docs/demo', staged: false }))
    assert.equal(await git('ls-files', '--stage'), before)
    await worker.request('notes.deleteThread', key)
    await git('add', '-u')
    const deleted = (await worker.request('notes.getSnapshot', {})).gitChanges?.[0]
    assert.ok(deleted?.staged && deleted.status === 'deleted')
    assert.ok((await worker.request('notes.gitDiff', { ...key, staged: true })).text.includes('deleted file'))
  }))

test('omitting author email only affects newly written identity fields', () =>
  withWorkspace(async (root, worker) => {
    const { thread } = await worker.request('notes.createThread', note)
    const host = makeHost(root, '.orca-reviews', true)
    const privacy = await start(host)
    try {
      const newNote = await privacy.request('notes.createThread', note)
      assert.equal(newNote.thread.author.email, undefined)
      const result = await privacy.request('notes.addReply', { ...target, threadId: thread.id, body: 'No email', resolve: true })
      assert.equal(result.thread.author.email, 'author@example.com')
      assert.equal(result.thread.replies[0].author.email, undefined)
      assert.equal(result.thread.statusHistory.at(-1)?.by.email, undefined)
    } finally {
      await privacy.deactivate()
    }
  }))

test('triage is revision checked and shared across workers, while reads only access the stored JSON', () =>
  withWorkspace(async (root, worker) => {
    const { thread } = await worker.request('notes.createThread', note)
    const owner = { name: 'Review peer', email: 'peer@example.org' }
    const input = { ...target, threadId: thread.id, category: 'blocker' as const, assignee: owner, expectedUpdatedAt: thread.updatedAt }
    const current = (await worker.request('notes.setTriage', input)).thread
    const path = getThreadFilePath(root, thread.id)
    const raw = await readFile(path, 'utf8')
    assert.equal(current.schemaVersion, 2)
    assert.equal(current.review?.triage?.[0].by.name, 'Author')
    await assert.rejects(worker.request('notes.setTriage', { ...input, assignee: null }))
    await assert.rejects(worker.request('notes.setTriage', { ...input, expectedUpdatedAt: current.updatedAt, assignee: { name: '' } }))
    const other = await start(makeHost(root, '.orca-reviews'))
    try {
      const view = await other.request('notes.getSnapshot', {})
      assert.deepEqual(view.threads[0].review?.triage?.[0].assignee, owner)
      const exported = await other.request('notes.exportSummary', { ...target, filter: { category: 'blocker' } })
      assert.ok(exported.markdown.includes('Review peer') && exported.markdown.includes('Blocker'))
      assert.equal(await readFile(path, 'utf8'), raw)
      const cleared = (await other.request('notes.setTriage', { ...input, expectedUpdatedAt: current.updatedAt, assignee: null })).thread
      assert.equal(cleared.review?.triage?.at(-1)?.assignee, null)
      assert.equal(cleared.review?.triage?.length, 2)
    } finally {
      await other.deactivate()
    }
  }))

test('proposals capture raw Markdown, preserve decisions, and never apply changes to source', () =>
  withWorkspace(async (root, worker) => {
    const path = join(root, note.filePath)
    const original = 'title\nReview **this** section.\n'
    await writeFile(path, original, 'utf8')
    const { thread } = await worker.request('notes.createThread', { ...note, anchor: {
      exact: 'Review this section.', startLine: 2, endLine: 2
    } })
    const input = { ...target, threadId: thread.id }
    const source = await worker.request('notes.suggestionSource', input)
    assert.equal(source.original, 'Review **this** section.')
    const change = { ...input, ...source, replacement: 'Replace this.', reason: 'Be concise' }
    await assert.rejects(worker.request('notes.addSuggestion', { ...change, original: 'forged' }))
    await assert.rejects(worker.request('notes.addSuggestion', { ...change, replacement: source.original }))
    const created = await worker.request('notes.addSuggestion', change)
    const suggestion = created.thread.review!.suggestions![0]
    assert.equal(suggestion.status, 'proposed')
    assert.equal(suggestion.origin, 'reviewer')
    assert.equal(created.thread.schemaVersion, 2)
    await assert.rejects(worker.request('notes.addSuggestion', change))
    await writeFile(path, 'extra\n' + original, 'utf8')
    const decision = { ...input, expectedUpdatedAt: created.thread.updatedAt, suggestionId: suggestion.id, status: 'accepted' as const }
    const accepted = await worker.request('notes.decideSuggestion', decision)
    assert.equal(accepted.thread.review!.suggestions![0].decision?.by.name, 'Author')
    assert.equal(accepted.thread.review!.suggestions![0].status, 'accepted')
    assert.equal(accepted.thread.status, 'open')
    await assert.rejects(worker.request('notes.decideSuggestion', { ...decision, status: 'rejected' }))
    const summary = await worker.request('notes.exportSummary', { ...target, filter: { suggestions: 'accepted' } })
    assert.equal(summary.count, 1)
    assert.ok(summary.markdown.includes('Accepted') && summary.markdown.includes('Replace this.'))
    assert.equal(await readFile(path, 'utf8'), 'extra\n' + original)
  }))

test('changed quotes cannot be accepted and transitory stale flags never enter shared files', () =>
  withWorkspace(async (root, worker) => {
    const { thread } = await worker.request('notes.createThread', note)
    const request = { ...target, threadId: thread.id }
    const source = await worker.request('notes.suggestionSource', request)
    const input = { ...request, ...source, replacement: '', reason: 'Remove obsolete wording' }
    const path = join(root, note.filePath)
    await writeFile(path, 'unknown', 'utf8')
    await assert.rejects(worker.request('notes.addSuggestion', input))
    await writeFile(path, 'demo', 'utf8')
    const proposed = (await worker.request('notes.addSuggestion', input)).thread
    const id = proposed.review!.suggestions![0].id
    const decision = { ...request, suggestionId: id, expectedUpdatedAt: proposed.updatedAt }
    await writeFile(path, 'new source', 'utf8')
    await assert.rejects(worker.request('notes.decideSuggestion', { ...decision, status: 'accepted' }))
    await assert.rejects(worker.request('notes.suggestionSource', request))
    const snap = await worker.request('notes.getSnapshot', {})
    assert.deepEqual(snap.threads[0].staleSuggestionIds, [id])
    const rejected = await worker.request('notes.decideSuggestion', { ...decision, status: 'rejected' })
    assert.equal(rejected.thread.review!.suggestions![0].status, 'rejected')
    assert.ok(!(await readFile(getThreadFilePath(root, thread.id), 'utf8')).includes('staleSuggestionIds'))
    assert.equal(await readFile(path, 'utf8'), 'new source')
  }))

test('line-only and ambiguous quotes require explicit reattachment before proposals are allowed', () =>
  withWorkspace(async (root, worker) => {
    await writeFile(join(root, note.filePath), 'demo\ndemo', 'utf8')
    for (const exact of ['', 'demo']) {
      const { thread } = await worker.request('notes.createThread', { ...note, anchor: { ...note.anchor, exact } })
      await assert.rejects(worker.request('notes.suggestionSource', { ...target, threadId: thread.id }))
    }
  }))
