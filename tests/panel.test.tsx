import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panelModule from '../src/panel'
import type { WorkspaceSnapshot } from '../src/types'

function makeSnapshot(): WorkspaceSnapshot {
  return {
    issues: [],
    workspaceId: 'ws-1',
    workspaceName: 'demo-repo',
    workspacePath: '/tmp/demo-repo',
    branch: 'main',
    storageDir: '.orca-reviews',
    currentAuthor: { name: 'yanhaizhe' },
    headCommit: 'a1b2c3d',
    language: 'zh-CN',
    languageSetting: 'zh-CN',
    showResolvedInEditor: true,
    authors: ['alice', 'bob'],
    counts: { total: 2, open: 1, resolved: 1, replies: 1 },
    markdownFiles: [
      {
        relativePath: 'docs/spec.md',
        fileName: 'spec.md',
        sha256: 'hash-1',
        size: 512,
        mtimeMs: 1700000000000,
        openCount: 1,
        resolvedCount: 1
      }
    ],
    threads: [
      {
        schemaVersion: 1,
        id: 'thr_20261228_aaaa1111',
        filePath: 'docs/spec.md',
        status: 'open',
        createdAt: '2026-12-28T08:00:00.000Z',
        updatedAt: '2026-12-28T09:00:00.000Z',
        author: { name: 'alice' },
        anchor: { exact: '并发合并策略', startLine: 15, endLine: 15 },
        body: '需要确认并发回复的合并方式。',
        replies: [
          {
            id: 'rep_20261228_bbbb2222',
            parentId: null,
            author: { name: 'bob' },
            body: '按 reply.id 合并即可避免丢数据。',
            createdAt: '2026-12-28T08:30:00.000Z'
          }
        ],
        statusHistory: [
          {
            id: 'evt_1',
            action: 'opened',
            by: { name: 'alice' },
            at: '2026-12-28T08:00:00.000Z'
          }
        ]
      },
      {
        schemaVersion: 1,
        id: 'thr_20261228_cccc3333',
        filePath: 'docs/spec.md',
        status: 'resolved',
        createdAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T09:00:00.000Z',
        author: { name: 'bob' },
        anchor: { exact: '目录名', startLine: 3, endLine: 3 },
        body: '已统一为 .orca-reviews。',
        replies: [],
        statusHistory: []
      }
    ]
  }
}

describe('ReviewNotesPanel', () => {
  test('renders threads, supports nested replies, status toggle, and filters', async () => {
    const addedReplies: unknown[] = []
    const statusChanges: unknown[] = []
    const openedDocs: unknown[] = []

    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
      requests: {
        'notes.getSnapshot': () => makeSnapshot(),
        'notes.addReply': (input) => {
          addedReplies.push(input)
          return { thread: makeSnapshot().threads[0], replyId: 'rep_new' }
        },
        'notes.setStatus': (input) => {
          statusChanges.push(input)
          return { thread: makeSnapshot().threads[0] }
        },
        'notes.openDocument': (input) => {
          openedDocs.push(input)
          return { opened: true }
        }
      }
    })

    const panel = await mount(panelModule, { host, locale: 'zh-CN' })
    try {
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.warnings.length, 0)
      assert.ok(panel.find({ text: '需要确认并发回复的合并方式。' }))
      assert.ok(panel.find({ text: '按 reply.id 合并即可避免丢数据。' }))

      // Open document on first thread
      const openBtns = panel.findAll({ label: '打开文档' })
      assert.equal(openBtns.length, 2)
      await panel.press(openBtns[0])
      assert.deepEqual(openedDocs[0], {
        workspaceId: 'ws-1',
        storageDir: '.orca-reviews',
        filePath: 'docs/spec.md',
        threadId: 'thr_20261228_aaaa1111'
      })

      // Reply to bob's nested reply (the second "回复" button belongs to bob's reply)
      const replyBtns = panel.findAll({ text: '回复' })
      assert.ok(replyBtns.length >= 2)
      await panel.press(replyBtns[1])
      await panel.type({ label: '回复 bob' }, '同意按 ID 合并！')
      await panel.press({ text: '发送回复' })
      assert.deepEqual(addedReplies[0], {
        workspaceId: 'ws-1',
        storageDir: '.orca-reviews',
        threadId: 'thr_20261228_aaaa1111',
        parentId: 'rep_20261228_bbbb2222',
        body: '同意按 ID 合并！'
      })

      // Mark open thread resolved
      await panel.press({ label: '标记已解决' })
      assert.deepEqual(statusChanges[0], {
        workspaceId: 'ws-1',
        storageDir: '.orca-reviews',
        threadId: 'thr_20261228_aaaa1111',
        status: 'resolved'
      })

      // Filter by status = resolved
      await panel.press({ label: '搜索与筛选' })
      await panel.select({ label: '状态' }, 'resolved')
      assert.equal(panel.find({ text: '需要确认并发回复的合并方式。' }), null)
      assert.ok(panel.find({ text: '已统一为 .orca-reviews。' }))
    } finally {
      panel.unmount()
    }
  })
})

test('terminal events keep drafts, switching workspaces clears the old creation form', async () => {
  let snap = makeSnapshot()
  const panel = await mount(panelModule, {
    host: mockHost({ requests: { 'notes.getSnapshot': () => snap } }),
    locale: 'zh-CN'
  })
  try {
    const context = { workspaceId: 'ws-1', displayName: 'demo-repo', branch: 'main', terminals: [{ id: 't1' }] }
    await panel.press(panel.findAll({ text: '回复' })[0])
    await panel.type({ label: '回复 alice' }, '未提交的回复')
    await panel.emit('workspace.changed', { context })
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.valueOf({ label: '回复 alice' }), '未提交的回复')
    await panel.select({ label: 'Git 协作批注' }, 'files')
    await panel.press({ text: '添加文档批注' })
    await panel.type({ label: '新建协作批注' }, '工作区 A')
    snap = { ...makeSnapshot(), workspaceId: 'ws-2', workspacePath: '/tmp/second' }
    await panel.emit('workspace.changed', { context: { ...context, workspaceId: 'ws-2' } })
    assert.equal(panel.find({ text: '保存批注' }), null)
    await panel.press({ text: '添加文档批注' })
    assert.equal(panel.valueOf({ label: '新建协作批注' }), '')
    assert.deepEqual(panel.errors, [])
  } finally {
    await panel.unmount()
  }
})

test('reports damaged files and requires explicit confirmation before deleting threads or replies', async () => {
  const calls: unknown[] = []
  const snap = makeSnapshot()
  snap.issues = [{ path: '.orca-reviews/threads/broken.json', reason: 'invalidJson' }]
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.deleteThread': (input) => {
        calls.push(input)
        return { deleted: true, threadId: input.threadId }
      },
      'notes.deleteReply': (input) => {
        calls.push(input)
        return { thread: snap.threads[0] }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    assert.ok(panel.find({ text: /broken\.json.*JSON/ }))
    await panel.press(panel.findAll({ label: '删除线程' })[0])
    assert.ok(panel.find({ text: '确认删除这条批注线程及其所有回复？' }))
    await panel.press({ text: '取消' })
    assert.deepEqual(calls, [])
    await panel.press({ label: '删除' })
    assert.deepEqual(calls, [])
    await panel.press({ text: '确认删除' })
    const scope = { workspaceId: 'ws-1', storageDir: '.orca-reviews', threadId: snap.threads[0].id, expectedUpdatedAt: snap.threads[0].updatedAt }
    assert.deepEqual(calls[0], { ...scope, replyId: snap.threads[0].replies[0].id })
    await panel.press(panel.findAll({ label: '删除线程' })[0])
    await panel.press({ text: '确认删除' })
    assert.deepEqual(calls[1], scope)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})
