import { defineCheck } from 'orca/testing'
import type { WorkspaceSnapshot } from './types'

const sampleSnapshot: WorkspaceSnapshot = {
  issues: [],
  workspaceId: 'ws-demo',
  workspaceName: 'docs-repo',
  workspacePath: '/tmp/docs-repo',
  branch: 'main',
  storageDir: '.orca-reviews',
  currentAuthor: { name: 'yanhaizhe', email: 'yanhaizhe@example.com' },
  headCommit: 'a1b2c3d',
  language: 'zh-CN',
  languageSetting: 'zh-CN',
  showResolvedInEditor: true,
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
          at: '2026-12-27T11:00:00.000Z'
        }
      ]
    }
  ]
}

export default defineCheck({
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
        threads: [],
        authors: [],
        counts: { total: 0, open: 0, resolved: 0, replies: 0 }
      })
    }
  },
  'no-workspace': {
    theme: 'dark',
    requests: {
      'notes.getSnapshot': () => ({
        ...sampleSnapshot,
        workspaceId: null,
        workspacePath: null,
        threads: [],
        markdownFiles: [],
        authors: [],
        counts: { total: 0, open: 0, resolved: 0, replies: 0 }
      })
    }
  }
})
