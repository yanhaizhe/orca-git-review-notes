import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { createAnchorFromRange, locateAnchorInText } from '../src/anchor'
import {
  addReplyToThread,
  buildReplyTree,
  createThreadRecord,
  deleteReplyInThread,
  filterThreads,
  flattenReplyTree,
  mergeReviewThreads,
  normalizeRepoRelativePath,
  readAllThreadsFromDisk,
  sanitizeStorageDir,
  transitionThreadStatus,
  writeThreadToDisk
} from '../src/store'
import { renderMarkdownToHtml } from '../editor/markdown'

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

    // Deleting a parent reply with children soft-deletes it so descendants stay attached
    const afterSoftDelete = deleteReplyInThread(r3.thread, r1.reply.id, new Date('2026-12-28T08:20:00.000Z'))
    assert.equal(afterSoftDelete.replies.length, 3)
    assert.equal(afterSoftDelete.replies.find((r) => r.id === r1.reply.id)?.deleted, true)

    // Deleting a leaf reply removes it cleanly
    const afterLeafDelete = deleteReplyInThread(afterSoftDelete, r3.reply.id, new Date('2026-12-28T08:25:00.000Z'))
    assert.equal(afterLeafDelete.replies.length, 2)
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

describe('markdown renderer safety and source mapping', () => {
  test('escapes raw html and preserves source line attributes', () => {
    const md = '# Heading\n\nParagraph with <script>alert(1)</script> and **bold**.\n\n- [x] Done'
    const html = renderMarkdownToHtml(md)
    assert.ok(!html.includes('<script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('<h1 data-source-start="1" data-source-end="1">Heading</h1>'))
    assert.ok(html.includes('<strong>bold</strong>'))
    assert.ok(html.includes('data-source-start="5"'))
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
