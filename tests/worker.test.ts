import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'
import type { ResolvedDocumentResult, WorkspaceSnapshot } from '../src/types'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('git-review-notes worker', () => {
  test('creates threads, supports nested replies, status transitions, and document resolution', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'git-review-notes-worker-'))
    const docContent = '# Design Doc\n\nSingle-file per thread keeps Git merges clean.\n'
    try {
      await mkdir(join(dir, 'docs'), { recursive: true })
      await writeFile(join(dir, 'docs/design.md'), docContent, 'utf8')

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
        // 1. Resolve document via sha256
        const resolved = (await worker.request('notes.resolveDocument', {
          text: docContent,
          sha256: sha256(docContent),
          locale: 'zh-CN'
        })) as ResolvedDocumentResult
        assert.equal(resolved.matchedPath, 'docs/design.md')
        assert.equal(resolved.threads.length, 0)
        assert.equal(resolved.currentAuthor.name, 'alice')

        // 2. Create a thread (writes to .orca-reviews/threads/<id>.json)
        const created = (await worker.request('notes.createThread', {
          workspaceId: 'ws-1',
          filePath: 'docs/design.md',
          anchor: {
            exact: 'Single-file per thread',
            startLine: 3,
            endLine: 3
          },
          body: 'Let us also document reply nesting.'
        })) as { thread: { id: string; status: string } }

        const threadId = created.thread.id
        const rawJson = await readFile(join(dir, '.orca-reviews', 'threads', `${threadId}.json`), 'utf8')
        const parsedOnDisk = JSON.parse(rawJson)
        assert.equal(parsedOnDisk.filePath, 'docs/design.md')
        assert.equal(parsedOnDisk.author.name, 'alice')

        // 3. Add level-1 reply and level-2 nested reply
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
        })) as { thread: { replies: { id: string; parentId: string | null }[] }; replyId: string }

        assert.equal(r2.thread.replies.length, 2)
        assert.equal(r2.thread.replies[1].parentId, r1.replyId)

        // 4. Status transitions: open -> resolved -> open
        const resolvedThread = (await worker.request('notes.setStatus', {
          workspaceId: 'ws-1',
          threadId,
          status: 'resolved'
        })) as { thread: { status: string; statusHistory: { action: string }[] } }
        assert.equal(resolvedThread.thread.status, 'resolved')
        assert.equal(resolvedThread.thread.statusHistory.map((e) => e.action).join(','), 'opened,resolved')

        const reopenedThread = (await worker.request('notes.setStatus', {
          workspaceId: 'ws-1',
          threadId,
          status: 'open'
        })) as { thread: { status: string; statusHistory: { action: string }[] } }
        assert.equal(reopenedThread.thread.status, 'open')
        assert.equal(
          reopenedThread.thread.statusHistory.map((e) => e.action).join(','),
          'opened,resolved,reopened'
        )

        // 5. Snapshot reports counts and files
        const snap = (await worker.request('notes.getSnapshot', { locale: 'zh-CN' })) as WorkspaceSnapshot
        assert.equal(snap.counts.total, 1)
        assert.equal(snap.counts.open, 1)
        assert.equal(snap.counts.replies, 2)
        assert.equal(snap.markdownFiles.length, 1)
        assert.equal(snap.markdownFiles[0].openCount, 1)

        // 6. Opening doc sets focus hint for resolveDocument
        await worker.request('notes.openDocument', {
          workspaceId: 'ws-1',
          filePath: 'docs/design.md',
          threadId
        })
        assert.equal(host.callsOf('editor.open').length, 1)

        const resolvedAfterOpen = (await worker.request('notes.resolveDocument', {
          text: docContent,
          sha256: sha256(docContent)
        })) as ResolvedDocumentResult
        assert.equal(resolvedAfterOpen.focusThreadId, threadId)

        // 7. Delete reply (leaf physically removed) & delete thread
        const afterDelReply = (await worker.request('notes.deleteReply', {
          workspaceId: 'ws-1',
          threadId,
          replyId: r2.replyId
        })) as { thread: { replies: unknown[] } }
        assert.equal(afterDelReply.thread.replies.length, 1)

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
