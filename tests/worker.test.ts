import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { addReplyToThread, serializeReviewThread } from '../src/store'
import * as workerModule from '../src/worker'
import type { ReviewThread, WorkspaceSnapshot } from '../src/types'

const execFileAsync = promisify(execFile)

describe('git-review-notes worker', () => {
  test('creates threads with enriched anchors, nested replies, status transitions, git status, conflict merge, migration, and export', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'git-review-notes-worker-'))
    const docContent = '# Design Doc\n\nSingle-file per thread keeps Git merges clean.\n'
    try {
      await execFileAsync('git', ['init'], { cwd: dir })
      await mkdir(join(dir, 'docs'), { recursive: true })
      await writeFile(join(dir, 'docs/design.md'), docContent, 'utf8')
      await writeFile(join(dir, 'docs/design-v2.md'), docContent, 'utf8')

      const host = mockHost({
        capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
        settings: {
          language: 'zh-CN',
          storageDir: '.orca-reviews',
          authorName: 'alice',
          authorEmail: 'alice@example.com',
          showResolvedInEditor: true
        },
        results: {
          'workspace.readContext': {
            workspaceId: 'ws-1',
            branch: 'feat/reviews',
            displayName: 'demo-repo',
            terminals: []
          },
          'workspace.list': {
            workspaces: [
              {
                id: 'ws-1',
                kind: 'worktree',
                name: 'demo-repo',
                path: dir,
                branch: 'feat/reviews',
                hostId: 'local'
              }
            ],
            truncated: false
          },
          'editor.open': { opened: true },
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(workerModule, {
        host,
        events: ['workspace.changed'],
        commands: ['gitReviewNotes.refresh']
      })

      try {
        // 1. Create a thread (automatically enriches prefix/suffix/startColumn from disk)
        const created = (await worker.request('notes.createThread', {
          workspaceId: 'ws-1',
          filePath: 'docs/design.md',
          anchor: {
            exact: 'Single-file per thread',
            startLine: 3,
            endLine: 3
          },
          body: 'Let us also document reply nesting.'
        })) as { thread: ReviewThread }

        const threadId = created.thread.id
        assert.ok(created.thread.anchor.suffix?.includes('keeps Git merges'))
        assert.equal(created.thread.anchor.startColumn, 1)
        const rawJson = await readFile(join(dir, '.orca-reviews', 'threads', `${threadId}.json`), 'utf8')
        const parsedOnDisk = JSON.parse(rawJson)
        assert.equal(parsedOnDisk.filePath, 'docs/design.md')
        assert.equal(parsedOnDisk.author.name, 'alice')

        // 2. Add level-1 reply and level-2 nested reply
        const r1 = (await worker.request('notes.addReply', {
          workspaceId: 'ws-1',
          threadId,
          parentId: null,
          body: 'Good idea, using parentId.'
        })) as { replyId: string }

        const r2 = (await worker.request('notes.addReply', {
          workspaceId: 'ws-1',
          threadId,
          parentId: r1.replyId,
          body: 'Agreed on parentId nesting!'
        })) as { thread: ReviewThread; replyId: string }

        assert.equal(r2.thread.replies.length, 2)
        assert.equal(r2.thread.replies[1].parentId, r1.replyId)

        // 3. Status transitions: open -> resolved (with note) -> open
        const resolvedThread = (await worker.request('notes.setStatus', {
          workspaceId: 'ws-1',
          threadId,
          status: 'resolved',
          note: 'Documented in section 2'
        })) as { thread: ReviewThread }
        assert.equal(resolvedThread.thread.status, 'resolved')
        assert.equal(resolvedThread.thread.statusHistory.map((e) => e.action).join(','), 'opened,resolved')
        assert.equal(resolvedThread.thread.statusHistory[1].note, 'Documented in section 2')

        const reopenedThread = (await worker.request('notes.setStatus', {
          workspaceId: 'ws-1',
          threadId,
          status: 'open'
        })) as { thread: ReviewThread }
        assert.equal(reopenedThread.thread.status, 'open')
        assert.equal(
          reopenedThread.thread.statusHistory.map((e) => e.action).join(','),
          'opened,resolved,reopened'
        )

        // 4. Snapshot reports counts, files, and git untracked status
        const snap = (await worker.request('notes.getSnapshot', { locale: 'zh-CN' })) as WorkspaceSnapshot
        assert.equal(snap.counts.total, 1)
        assert.equal(snap.counts.open, 1)
        assert.equal(snap.counts.replies, 2)
        assert.equal(snap.markdownFiles.length, 2)
        assert.equal(snap.gitStatusByThread?.[threadId], 'untracked')

        // 5. Export Markdown summary
        const exported = (await worker.request('notes.exportSummary', {
          workspaceId: 'ws-1',
          filter: { status: 'open' }
        })) as { markdown: string; count: number; suggestedName: string }
        assert.equal(exported.count, 1)
        assert.ok(exported.markdown.includes('docs/design.md'))
        assert.ok(exported.markdown.includes('Agreed on parentId nesting!'))
        assert.equal(exported.suggestedName, 'demo-repo-review-notes.md')

        // 6. Auto-resolve Git conflict on thread file
        const theirs = addReplyToThread(reopenedThread.thread, {
          author: { name: 'bob' },
          body: 'Reply from remote branch'
        }).thread
        const conflictText = [
          '<<<<<<< HEAD',
          serializeReviewThread(reopenedThread.thread).trimEnd(),
          '=======',
          serializeReviewThread(theirs).trimEnd(),
          '>>>>>>> origin/main',
          ''
        ].join('\n')
        await writeFile(join(dir, '.orca-reviews', 'threads', `${threadId}.json`), conflictText, 'utf8')
        const conflictSnap = (await worker.request('notes.getSnapshot', {})) as WorkspaceSnapshot
        assert.equal(conflictSnap.issues[0]?.conflict, true)
        const preview = await worker.request('notes.previewConflict', {
          workspaceId: 'ws-1', path: conflictSnap.issues[0].path
        })
        assert.equal(preview.thread.replies.length, 3)
        assert.equal(await readFile(join(dir, conflictSnap.issues[0].path), 'utf8'), conflictText)
        const resolvedConflict = (await worker.request('notes.resolveConflict', {
          expectedVersion: preview.version,
          workspaceId: 'ws-1',
          path: conflictSnap.issues[0].path
        })) as { thread: ReviewThread }
        assert.equal(resolvedConflict.thread.replies.length, 3)

        // 7. Missing file detection and batch path migration
        await rm(join(dir, 'docs/design.md'))
        const missingSnap = (await worker.request('notes.getSnapshot', {})) as WorkspaceSnapshot
        assert.deepEqual(missingSnap.missingFiles, ['docs/design.md'])
        const plan = await worker.request('notes.previewMigration', {
          workspaceId: 'ws-1',
          fromFilePath: 'docs/design.md',
          toFilePath: 'docs/design-v2.md'
        })
        const migrated = await worker.request('notes.migrateFilePath', { workspaceId: 'ws-1', ...plan })
        assert.equal(migrated.migrated, 1)
        const afterMigrateSnap = (await worker.request('notes.getSnapshot', {})) as WorkspaceSnapshot
        assert.equal(afterMigrateSnap.missingFiles, undefined)
        assert.equal(afterMigrateSnap.threads[0].filePath, 'docs/design-v2.md')

        // 8. Opening doc invokes editor.open
        await worker.request('notes.openDocument', {
          workspaceId: 'ws-1',
          filePath: 'docs/design-v2.md',
          threadId
        })
        assert.equal(host.callsOf('editor.open').length, 1)

        // 9. Delete reply (leaf physically removed) & delete thread
        const afterDelReply = (await worker.request('notes.deleteReply', {
          workspaceId: 'ws-1',
          threadId,
          replyId: r2.replyId
        })) as { thread: { replies: unknown[] } }
        assert.equal(afterDelReply.thread.replies.length, 2)

        await worker.request('notes.deleteThread', { workspaceId: 'ws-1', threadId })
        const afterDelSnap = (await worker.request('notes.getSnapshot', {})) as WorkspaceSnapshot
        assert.equal(afterDelSnap.counts.total, 0)
        assert.equal(worker.refusals.length, 0)
      } finally {
        await worker.deactivate()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
