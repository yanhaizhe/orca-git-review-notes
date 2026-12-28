import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { createAnchorFromRange, locateAnchorInText } from '../src/anchor'
import {
  addReplyToThread,
  buildReplyTree,
  createThreadRecord,
  deleteReplyInThread,
  editReplyInThread,
  filterThreads,
  flattenReplyTree,
  mergeReviewThreads,
  normalizeRepoRelativePath,
  parseConflictSides,
  previewConflictFileOnDisk,
  readAllThreadsFromDisk,
  resolveConflictFileOnDisk,
  sanitizeStorageDir,
  serializeReviewThread,
  transitionThreadStatus,
  updateThreadBody,
  updateThreadFilePath,
  writeThreadToDisk
} from '../src/store'
import { formatThreadsMarkdownSummary } from '../src/thread-model'

describe('anchor relocation', () => {
  test('relocates text accurately after lines shift above it', () => {
    const original = '# Title\n\nIntro paragraph.\n\nTarget phrase for review here.\n\nFooter.'
    const start = original.indexOf('Target phrase')
    const anchor = createAnchorFromRange(original, start, start + 'Target phrase'.length, 'abc1234')
    assert.equal(anchor.startLine, 5)

    const shifted = '# Title\n\nAdded line 1\nAdded line 2\nAdded line 3\n\nIntro paragraph.\n\nTarget phrase for review here.\n\nFooter.'
    const located = locateAnchorInText(shifted, anchor)
    assert.equal(located.matched, true)
    assert.equal(located.confidence, 'context')
    assert.equal(located.startLine, 9)
    assert.equal(shifted.slice(located.startOffset, located.endOffset), 'Target phrase')
  })

  test('disambiguates repeated text using prefix/suffix context', () => {
    const doc = 'Alpha token one.\nBeta token two.\nGamma token three.'
    const idx = doc.indexOf('token', doc.indexOf('Beta'))
    const anchor = createAnchorFromRange(doc, idx, idx + 'token'.length)

    const located = locateAnchorInText(doc, anchor)
    assert.equal(located.matched, true)
    assert.equal(located.startLine, 2)
  })

  test('marks anchor orphaned when quoted text is deleted', () => {
    const anchor = createAnchorFromRange('Old sentence removed completely.', 0, 12)
    const located = locateAnchorInText('Completely rewritten document.', anchor)
    assert.equal(located.matched, false)
    assert.equal(located.confidence, 'orphaned')
  })
})

describe('Git thread storage, merging, and multi-level replies', () => {
  test('sanitizes storage directory and rejects path traversal', () => {
    assert.equal(sanitizeStorageDir('../escape'), '.orca-reviews')
    assert.equal(sanitizeStorageDir('  docs/reviews/ '), 'docs/reviews')
    assert.throws(() => normalizeRepoRelativePath('../secret.md'))
    assert.equal(normalizeRepoRelativePath('docs\\guide\\intro.md'), 'docs/guide/intro.md')
  })

  test('builds and flattens multi-level reply trees in deterministic order', () => {
    const base = createThreadRecord({
      filePath: 'docs/spec.md',
      author: { name: 'alice' },
      anchor: { exact: 'consensus', startLine: 10, endLine: 10 },
      body: 'Should we clarify this?',
      now: new Date('2026-12-28T08:00:00.000Z')
    })

    const r1 = addReplyToThread(base, {
      author: { name: 'bob' },
      body: 'Level 1 reply',
      now: new Date('2026-12-28T08:05:00.000Z')
    })
    const r2 = addReplyToThread(r1.thread, {
      parentId: r1.reply.id,
      author: { name: 'charlie' },
      body: 'Level 2 reply to bob',
      now: new Date('2026-12-28T08:10:00.000Z')
    })
    const r3 = addReplyToThread(r2.thread, {
      parentId: r2.reply.id,
      author: { name: 'alice' },
      body: 'Level 3 reply to charlie',
      now: new Date('2026-12-28T08:15:00.000Z')
    })

    const flat = flattenReplyTree(buildReplyTree(r3.thread.replies))
    assert.equal(flat.length, 3)
    assert.equal(flat[0].depth, 0)
    assert.equal(flat[0].parentAuthorName, null)
    assert.equal(flat[1].depth, 1)
    assert.equal(flat[1].parentAuthorName, 'bob')
    assert.equal(flat[2].depth, 2)
    assert.equal(flat[2].parentAuthorName, 'charlie')
    assert.deepEqual(flat.map(item => item.label), ['#1', '#1.1', '#1.1.1'])
    assert.equal(flat[2].parent?.reply.id, r2.reply.id)
    assert.equal(flat[2].parent?.label, '#1.1')

    // Deleting a parent reply with children soft-deletes it so descendants stay attached
    const afterSoftDelete = deleteReplyInThread(r3.thread, r1.reply.id, new Date('2026-12-28T08:20:00.000Z'))
    assert.equal(afterSoftDelete.replies.length, 3)
    assert.equal(afterSoftDelete.replies.find((r) => r.id === r1.reply.id)?.deleted, true)
    const retained = flattenReplyTree(buildReplyTree([...afterSoftDelete.replies].reverse()))
    assert.equal(retained[1].parent?.reply.deleted, true)
    assert.equal(retained[2].label, '#1.1.1')

    // Deleting a leaf reply removes it cleanly
    const afterLeafDelete = deleteReplyInThread(afterSoftDelete, r3.reply.id, new Date('2026-12-28T08:25:00.000Z'))
    assert.equal(afterLeafDelete.replies.length, 2)

    // Deleting the last remaining child prunes the now-empty deleted parent placeholder too
    const afterPrune = deleteReplyInThread(afterLeafDelete, r2.reply.id, new Date('2026-12-28T08:30:00.000Z'))
    assert.equal(afterPrune.replies.length, 0)
    assert.deepEqual(afterPrune.deletedReplyIds, [r1.reply.id, r2.reply.id, r3.reply.id].sort())
  })

  test('merges concurrent replies and status changes without losing either side', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'git-review-notes-store-'))
    try {
      const initial = createThreadRecord({
        filePath: 'README.md',
        author: { name: 'alice' },
        anchor: { exact: 'Install', startLine: 3, endLine: 3 },
        body: 'Add install step',
        now: new Date('2026-12-28T08:00:00.000Z')
      })
      await writeThreadToDisk(dir, initial)

      // Bob writes a reply to disk (simulating a git pull)
      const bobVersion = addReplyToThread(initial, {
        author: { name: 'bob' },
        body: 'Added via git pull',
        now: new Date('2026-12-28T08:10:00.000Z')
      }).thread
      await writeThreadToDisk(dir, bobVersion)

      // Charlie concurrently replies from the older base and resolves the thread
      const charlieReply = addReplyToThread(initial, {
        author: { name: 'charlie' },
        body: 'My concurrent reply',
        now: new Date('2026-12-28T08:12:00.000Z')
      }).thread
      const charlieResolved = transitionThreadStatus(
        charlieReply,
        'resolved',
        { name: 'charlie' },
        undefined,
        new Date('2026-12-28T08:13:00.000Z')
      )

      const merged = mergeReviewThreads(bobVersion, charlieResolved)
      assert.equal(merged.replies.length, 2)
      assert.equal(merged.status, 'resolved')

      const saved = await writeThreadToDisk(dir, charlieResolved)
      assert.equal(saved.replies.length, 2)
      assert.equal(saved.status, 'resolved')

      const all = await readAllThreadsFromDisk(dir)
      assert.equal(all.length, 1)
      assert.equal(all[0].replies.length, 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('filters threads by status, file, author, and search query', () => {
    const t1 = createThreadRecord({
      filePath: 'docs/a.md',
      author: { name: 'alice' },
      anchor: { exact: 'auth flow', startLine: 2, endLine: 2 },
      body: 'Check token refresh'
    })
    const t1WithReply = addReplyToThread(t1, {
      author: { name: 'bob' },
      body: 'OAuth refresh looks fine'
    }).thread

    const t2 = transitionThreadStatus(
      createThreadRecord({
        filePath: 'docs/b.md',
        author: { name: 'charlie' },
        anchor: { exact: 'cache', startLine: 5, endLine: 5 },
        body: 'TTL updated'
      }),
      'resolved',
      { name: 'charlie' }
    )

    const all = [t1WithReply, t2]
    assert.equal(filterThreads(all, { status: 'open' }).length, 1)
    assert.equal(filterThreads(all, { status: 'resolved' }).length, 1)
    assert.equal(filterThreads(all, { filePath: 'docs/b.md' }).length, 1)
    assert.equal(filterThreads(all, { author: 'bob' }).length, 1)
    assert.equal(filterThreads(all, { query: 'oauth' }).length, 1)
  })
})

describe('conflict auto-merge and summary formatting', () => {
  test('parses 2-way and diff3 conflict markers and auto-merges conflicted thread JSON on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'git-review-notes-conflict-'))
    try {
      const base = createThreadRecord({
        filePath: 'docs/spec.md',
        author: { name: 'alice' },
        anchor: { exact: 'protocol', startLine: 4, endLine: 4 },
        body: 'Clarify protocol',
        now: new Date('2026-12-28T08:00:00.000Z')
      })
      const ours = addReplyToThread(base, {
        author: { name: 'bob' },
        body: 'Branch A reply',
        now: new Date('2026-12-28T08:05:00.000Z')
      }).thread
      const theirs = transitionThreadStatus(
        addReplyToThread(base, {
          author: { name: 'charlie' },
          body: 'Branch B reply',
          now: new Date('2026-12-28T08:06:00.000Z')
        }).thread,
        'resolved',
        { name: 'charlie' },
        'Fixed in PR',
        new Date('2026-12-28T08:07:00.000Z')
      )

      const conflicted = [
        '<<<<<<< HEAD',
        serializeReviewThread(ours).trimEnd(),
        '||||||| base',
        serializeReviewThread(base).trimEnd(),
        '=======',
        serializeReviewThread(theirs).trimEnd(),
        '>>>>>>> feat/branch-b',
        ''
      ].join('\n')

      const sides = parseConflictSides(conflicted)
      assert.ok(sides)
      const threadsDir = join(dir, '.orca-reviews', 'threads')
      await mkdir(threadsDir, { recursive: true })
      const filePath = join(threadsDir, `${base.id}.json`)
      await writeFile(filePath, conflicted, 'utf8')

      const issues: { path: string; reason: string; conflict?: boolean }[] = []
      const before = await readAllThreadsFromDisk(dir, '.orca-reviews', issues as never)
      assert.equal(before.length, 0)
      assert.equal(issues[0]?.conflict, true)

      const merged = await resolveConflictFileOnDisk(dir, base.id)
      assert.equal(merged.replies.length, 2)
      assert.equal(merged.status, 'resolved')
      const diskRaw = await readFile(filePath, 'utf8')
      assert.ok(!diskRaw.includes('<<<<<<<'))
      assert.equal((await readAllThreadsFromDisk(dir)).length, 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('formats markdown summary grouped by file with nested replies', () => {
    const base = createThreadRecord({
      filePath: 'docs/a.md',
      author: { name: 'alice' },
      anchor: { exact: 'important text', startLine: 10, endLine: 12 },
      body: 'Please clarify this section.'
    })
    const withReply = addReplyToThread(base, { author: { name: 'bob' }, body: 'Will update.' }).thread
    const md = formatThreadsMarkdownSummary([withReply], {
      title: 'Summary',
      metaLine: 'Workspace: demo · Branch: main · 1 threads',
      openLabel: 'Open',
      resolvedLabel: 'Resolved',
      deletedReplyLabel: '[Reply deleted]'
    })
    assert.ok(md.includes('# Summary'))
    assert.ok(md.includes('## docs/a.md'))
    assert.ok(md.includes('- [ ] **L10-L12** (Open · alice)'))
    assert.ok(md.includes('> important text'))
    assert.ok(md.includes('**#1 bob**: Will update.'))
  })
})

test('anchors retain line and column in identical, overlapping and frequently repeated passages', () => {
  const line = 'start' + 'a'.repeat(160) + 'end'
  const doc = Array(245).fill(line).join('\n')
  const start = doc.lastIndexOf('start') + 80
  const anchor = createAnchorFromRange(doc, start, start + 3)
  assert.equal(anchor.startColumn, 81)
  assert.equal(locateAnchorInText(doc, anchor).startOffset, start)
  assert.equal(locateAnchorInText(doc, { ...anchor, prefix: 'moved', suffix: 'moved' }).startOffset, start)
})

test('deleting a leaf wins against a newer stale reply and preserves a concurrent child', () => {
  const author = { name: 'Reviewer' }
  const base = createThreadRecord({
    filePath: 'README.md', author, body: 'Root', anchor: { exact: 'x', startLine: 1, endLine: 1 }
  })
  const { thread, reply } = addReplyToThread(base, { author, body: 'Remove this' })
  const deleted = deleteReplyInThread(thread, reply.id)
  const stale = addReplyToThread(thread, { author, body: 'Sibling' }).thread
  for (const result of [mergeReviewThreads(deleted, stale), mergeReviewThreads(stale, deleted)]) {
    assert.deepEqual(result.replies.map((r) => r.body), ['Sibling'])
    assert.deepEqual(result.deletedReplyIds, [reply.id])
  }
  const child = addReplyToThread(thread, { author, parentId: reply.id, body: 'Child' })
  const merged = mergeReviewThreads(deleted, child.thread)
  assert.equal(merged.replies[0].deleted, true)
  assert.equal(merged.replies[0].body, '')
  assert.equal(merged.replies[1].parentId, reply.id)
})

test('conflicting edits never pick a winner and only an unchanged preview can be applied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-merge-'))
  try {
    const author = { name: 'Reviewer' }
    const base = createThreadRecord({
      filePath: 'review.md', author, body: 'Root', anchor: { exact: 'x', startLine: 1, endLine: 1 }
    })
    const { thread, reply } = addReplyToThread(base, { author, body: 'Original' })
    const dir = join(root, '.orca-reviews', 'threads')
    await mkdir(dir, { recursive: true })
    const file = join(dir, thread.id + '.json')
    const conflict = (a: typeof thread, b: typeof thread) => [
      '<<<<<<< local', serializeReviewThread(a).trimEnd(), '=======',
      serializeReviewThread(b).trimEnd(), '>>>>>>> peer', ''
    ].join('\n')
    const date = new Date()
    const resolved = transitionThreadStatus(thread, 'resolved', author)
    const reopened = transitionThreadStatus(transitionThreadStatus(thread, 'resolved', author), 'open', author)
    const cases = [
      [updateThreadBody(thread, 'Body A', date), updateThreadBody(thread, 'Body B', date)],
      [editReplyInThread(thread, reply.id, 'A'), editReplyInThread(thread, reply.id, 'B')],
      [updateThreadFilePath(thread, 'a.md'), updateThreadFilePath(thread, 'b.md')],
      [deleteReplyInThread(thread, reply.id), editReplyInThread(thread, reply.id, 'B')],
      [resolved, reopened],
      [thread, { ...thread, anchor: { ...thread.anchor, startLine: 2, endLine: 2 } }]
    ]
    for (const [a, b] of cases) {
      const raw = conflict(a, b)
      await writeFile(file, raw, 'utf8')
      await assert.rejects(previewConflictFileOnDisk(root, thread.id))
      await assert.rejects(resolveConflictFileOnDisk(root, thread.id))
      assert.equal(await readFile(file, 'utf8'), raw)
    }
    const ours = addReplyToThread(thread, { author, body: 'First', parentId: reply.id }).thread
    const theirs = addReplyToThread(thread, { author, body: 'Second', parentId: reply.id }).thread
    const raw = conflict(ours, theirs)
    await writeFile(file, raw, 'utf8')
    const preview = await previewConflictFileOnDisk(root, thread.id)
    assert.equal(preview.thread.replies.length, 3)
    assert.equal(await readFile(file, 'utf8'), raw)
    await writeFile(file, raw + '\n', 'utf8')
    await assert.rejects(resolveConflictFileOnDisk(root, thread.id, '.orca-reviews', preview.version))
    assert.equal(await readFile(file, 'utf8'), raw + '\n')
    const fresh = await previewConflictFileOnDisk(root, thread.id)
    const result = await resolveConflictFileOnDisk(root, thread.id, '.orca-reviews', fresh.version)
    assert.deepEqual(result, fresh.thread)
    assert.equal(await readFile(file, 'utf8'), serializeReviewThread(result))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removing the entire reply chain prunes all placeholders even after a stale merge', () => {
  const author = { name: 'Reviewer' }
  const base = createThreadRecord({
    filePath: 'README.md', author, body: 'Root', anchor: { exact: 'x', startLine: 1, endLine: 1 }
  })
  const parent = addReplyToThread(base, { author, body: 'Parent' })
  const child = addReplyToThread(parent.thread, { author, parentId: parent.reply.id, body: 'Child' })
  const first = deleteReplyInThread(child.thread, parent.reply.id)
  const last = deleteReplyInThread(first, child.reply.id)
  assert.deepEqual(last.replies, [])
  assert.deepEqual(last.deletedReplyIds, [parent.reply.id, child.reply.id].sort())
  for (const merged of [mergeReviewThreads(last, child.thread), mergeReviewThreads(child.thread, last)]) {
    assert.deepEqual(merged.replies, [])
    assert.deepEqual(merged.deletedReplyIds, last.deletedReplyIds)
  }
})

test('a rendered selection spanning markup has balanced source boundaries even at either edge', () => {
  for (const text of ['[first](docs/a.md) and **last**', '**first** and [last](docs/b.md)',
    '[first](file(1).md) and `last`', '~~first~~ and __last__']) {
    const source = 'start\n' + text + '\nend'
    const result = locateAnchorInText(source, { exact: 'first and last', startLine: 1, endLine: 1 })
    assert.equal(result.confidence, 'normalized')
    assert.equal(source.slice(result.startOffset, result.endOffset), text)
  }
})
