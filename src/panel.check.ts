import { defineCheck } from 'orca/testing'
import type { WorkspaceSnapshot } from './types'

const sampleSnapshot: WorkspaceSnapshot = {
  nativeReview: { enabled: true, imported: 2 },
  issues: [],
  gitStatusByThread: { thr_20261228_demo0001: 'untracked' },
  workspaceId: 'ws-demo',
  workspaceName: 'docs-repo',
  workspacePath: '/tmp/docs-repo',
  branch: 'main',
  storageDir: '.orca-reviews',
  currentAuthor: { name: 'yanhaizhe', email: 'yanhaizhe@example.com' },
  headCommit: 'a1b2c3d',
  language: 'zh-CN',
  languageSetting: 'zh-CN',
  authors: ['alice', 'bob', 'yanhaizhe'],
  counts: { total: 2, open: 1, resolved: 1, replies: 2 },
  markdownFiles: [
    {
      relativePath: 'docs/architecture.md',
      fileName: 'architecture.md',
      sha256: 'abc123',
      size: 1200,
      mtimeMs: 1700000000000,
      openCount: 1,
      resolvedCount: 1
    }
  ],
  threads: [
    {
      schemaVersion: 1,
      id: 'thr_20261228_demo0001',
      filePath: 'docs/architecture.md',
      status: 'open',
      createdAt: '2026-12-28T08:00:00.000Z',
      updatedAt: '2026-12-28T09:00:00.000Z',
      author: { name: 'alice', email: 'alice@example.com' },
      anchor: {
        exact: '单线程单文件存储',
        prefix: '采用',
        suffix: '避免合并冲突',
        startLine: 12,
        endLine: 12,
        baseCommit: 'a1b2c3d'
      },
      body: '这里建议说明多人同时回复同一线程时的自动合并规则。',
      replies: [
        {
          id: 'rep_20261228_0001',
          parentId: null,
          author: { name: 'bob', email: 'bob@example.com' },
          body: '按 reply.id 合并并按创建时间排序可以避免覆盖。',
          createdAt: '2026-12-28T08:30:00.000Z'
        },
        {
          id: 'rep_20261228_0002',
          parentId: 'rep_20261228_0001',
          author: { name: 'yanhaizhe', email: 'yanhaizhe@example.com' },
          body: '赞同，同时支持对某条具体回复继续追问。',
          createdAt: '2026-12-28T09:00:00.000Z'
        }
      ],
      statusHistory: [
        {
          id: 'evt_20261228_0001',
          action: 'opened',
          by: { name: 'alice' },
          at: '2026-12-28T08:00:00.000Z'
        }
      ]
    },
    {
      schemaVersion: 1,
      id: 'thr_20261228_demo0002',
      filePath: 'docs/architecture.md',
      status: 'resolved',
      createdAt: '2026-12-27T10:00:00.000Z',
      updatedAt: '2026-12-27T11:00:00.000Z',
      author: { name: 'bob' },
      anchor: {
        exact: '目录规范',
        startLine: 4,
        endLine: 4
      },
      body: '目录名已确认采用 .orca-reviews/threads/。',
      replies: [],
      statusHistory: [
        {
          id: 'evt_20261227_0001',
          action: 'opened',
          by: { name: 'bob' },
          at: '2026-12-27T10:00:00.000Z'
        },
        {
          id: 'evt_20261227_0002',
          action: 'resolved',
          by: { name: 'yanhaizhe' },
          at: '2026-12-27T11:00:00.000Z',
          note: '已在 README 中补充目录说明'
        }
      ]
    }
  ]
}

export default defineCheck({
  'proposal-review': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => ({
        ...sampleSnapshot, language: 'en',
        threads: sampleSnapshot.threads.map((thread, i) => ({
          ...thread, schemaVersion: 2, staleSuggestionIds: i ? ['sug_' + i] : [],
          review: {
            updatedAt: thread.updatedAt,
            suggestions: [{
              id: 'sug_' + i, by: thread.author, at: thread.updatedAt, binding: 'a'.repeat(64),
              original: thread.anchor.exact, replacement: 'One JSON file per review thread',
              reason: 'Clarify the file layout', status: 'proposed', origin: i ? 'reviewer' : 'ai'
            }]
          }
        }))
      })
    }
  },
  'review-inbox': {
    theme: 'dark',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => ({
        ...sampleSnapshot,
        threads: sampleSnapshot.threads.map((thread, i) => ({
          ...thread, schemaVersion: 2, review: {
            updatedAt: thread.updatedAt,
            triage: [{
              id: 'evt_assigned_' + i, at: thread.updatedAt, by: thread.author,
              category: i ? 'question' : 'blocker', assignee: i ? null : sampleSnapshot.currentAuthor
            }]
          }
        }))
      })
    }
  },
  'source-review': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => ({
        ...sampleSnapshot, scanTruncated: true, missingFiles: ['docs/old.md'],
        threads: sampleSnapshot.threads.map((thread, index) => ({
          ...thread, currentLocation: {
            startLine: 17, endLine: 17, confidence: index === 0 ? 'ambiguous' : 'orphaned'
          }
        })),
        gitChanges: [{ id: sampleSnapshot.threads[0].id, code: 'MM',
          path: '.orca-reviews/threads/thr_20261228_demo0001.json', staged: true, unstaged: true, status: 'modified' }]
      })
    }
  },
  'large-review': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => {
        const first = sampleSnapshot.threads[0]
        const threads = Array.from({ length: 520 }, (_, index) => ({
          ...first, id: 'thr_review_' + index, body: first.body + ' #' + (index + 1),
          filePath: 'docs/design-' + (index % 300) + '.md', author: { name: 'Reviewer ' + index },
          replies: Array.from({ length: 10 }, (_, n) => ({
            ...first.replies[0], id: 'rep_' + index + '_' + n, body: 'Reply ' + (n + 1)
          }))
        }))
        return {
          ...sampleSnapshot,
          nativeReview: { enabled: true, imported: threads.length },
          gitStatusByThread: { thr_review_0: 'staged', thr_review_1: 'ignored' },
          threads,
          counts: { total: threads.length, open: threads.length, resolved: 0, replies: threads.length * 10 },
          authors: threads.map(thread => thread.author.name),
          markdownFiles: threads.slice(0, 300).map((thread, index) => ({
            ...sampleSnapshot.markdownFiles[0], relativePath: thread.filePath,
            fileName: 'design-' + index + '.md', openCount: index < 220 ? 2 : 1, resolvedCount: 0
          }))
        }
      }
    }
  },
  'native-unavailable': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => ({
        ...sampleSnapshot, nativeReview: { enabled: true, imported: 0, unavailable: true }
      })
    }
  },
  'native-skipped': {
    theme: 'dark',
    requests: {
      'notes.getSnapshot': (): WorkspaceSnapshot => ({
        ...sampleSnapshot,
        language: 'en',
        nativeReview: {
          enabled: true, imported: 3,
          skippedImports: [
            { filePath: 'docs/linked.md', reason: 'symlink' },
            { filePath: 'docs/locked.md', reason: 'cannotSave' }
          ]
        },
        issues: [{ path: '.orca-reviews/threads/thr_conflict.json', reason: 'invalidJson', conflict: true }],
        missingFiles: ['docs/old-design.md'],
        gitStatusByThread: { thr_20261228_demo0001: 'unmerged', thr_deleted: 'deleted' }
      })
    }
  },
  'populated-light': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': () => sampleSnapshot
    }
  },
  'populated-dark': {
    theme: 'dark',
    requests: {
      'notes.getSnapshot': () => sampleSnapshot
    }
  },
  'empty-workspace': {
    theme: 'light',
    requests: {
      'notes.getSnapshot': () => ({
        ...sampleSnapshot,
        nativeReview: { enabled: false, imported: 0 },
        threads: [],
        authors: [],
        counts: { total: 0, open: 0, resolved: 0, replies: 0 }
      })
    }
  },
  'no-workspace': {
    theme: 'dark',
    requests: {
      'notes.getSnapshot': () => {
        const { nativeReview: _native, gitStatusByThread: _git, ...rest } = sampleSnapshot
        return {
          ...rest,
          workspaceId: null,
          workspacePath: null,
          threads: [],
          markdownFiles: [],
          authors: [],
          counts: { total: 0, open: 0, resolved: 0, replies: 0 }
        }
      }
    }
  }
})
