import { assert, describe, hostError, mockHost, mount, test } from 'orca/testing'
import * as panelModule from '../src/panel'
import type { WorkspaceSnapshot } from '../src/types'

function requestIdOf(input: unknown): string {
  const { requestId } = input as { requestId: string }
  assert.ok(typeof requestId === 'string' && /^req_[a-z0-9]+_[a-z0-9]+$/.test(requestId))
  return requestId
}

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
        branch: 'main',
        storageDir: '.orca-reviews',
        filePath: 'docs/spec.md',
        threadId: 'thr_20261228_aaaa1111'
      })

      // Reply to bob's nested reply (the second "回复" button belongs to bob's reply)
      const replyBtns = panel.findAll({ text: '回复' })
      assert.ok(replyBtns.length >= 2)
      await panel.press(replyBtns[1])
      await panel.type({ label: '回复 #1 bob' }, '同意按 ID 合并！')
      await panel.press({ text: '发送回复' })
      assert.deepEqual(addedReplies[0], {
        requestId: requestIdOf(addedReplies[0]),
        workspaceId: 'ws-1',
        branch: 'main',
        storageDir: '.orca-reviews',
        threadId: 'thr_20261228_aaaa1111',
        parentId: 'rep_20261228_bbbb2222',
        body: '同意按 ID 合并！'
      })

      // Mark open thread resolved
      await panel.press({ label: '标记已解决' })
      assert.deepEqual(statusChanges[0], {
        workspaceId: 'ws-1',
        branch: 'main',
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

test('nested panel replies identify their parent and the composer still submits the precise ID', async () => {
  const snap = makeSnapshot()
  const thread = snap.threads[0]
  const first = thread.replies[0]
  thread.replies.push(
    { ...first, id: 'rep_sibling', body: '另一个问题', createdAt: '2026-12-28T08:35:00.000Z' },
    { ...first, id: 'rep_child', parentId: first.id, body: '子回复的内容', createdAt: '2026-12-28T08:38:00.000Z' }
  )
  const calls: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.addReply': input => {
        calls.push(input)
        return { thread, replyId: 'rep_new' }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    assert.ok(panel.find({ text: '#1.1' }))
    assert.ok(panel.find({ text: '↳ 回复 #1 bob' }))
    assert.ok(panel.find({ text: '#2' }))
    await panel.press(panel.findAll({ text: '回复' })[2])
    assert.ok(panel.find({ testId: 'rep_child' })?.text.includes('回复 #1.1 bob'))
    assert.ok(!panel.find({ testId: 'rep_sibling' })?.text.includes('回复 #1.1 bob'))
    assert.equal(panel.findAll({ text: '子回复的内容' }).length, 1)
    await panel.type({ label: '回复 #1.1 bob' }, '再确认一下')
    await panel.press({ text: '发送回复' })
    assert.deepEqual(calls, [{ workspaceId: snap.workspaceId, storageDir: snap.storageDir,
      branch: snap.branch, requestId: requestIdOf(calls[0]),
      threadId: thread.id, parentId: 'rep_child', body: '再确认一下' }])
    assert.equal(panel.errors.length, 0)
  } finally {
    panel.unmount()
  }
})

test('rich text toggle binds both actions to the displayed workspace and review folder', async () => {
  const snap = makeSnapshot()
  snap.threads = []
  snap.counts = { total: 0, open: 0, resolved: 0, replies: 0 }
  snap.nativeReview = { enabled: false, shown: 0, edited: 0 }
  const calls: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.setNativeReview': (input) => {
        calls.push(input)
        snap.nativeReview = { enabled: input.enabled, shown: 0, edited: 0 }
        return snap.nativeReview
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: '在此工作区启用' })
    assert.ok(panel.find({ text: '用 /git 加空格写 Git 批注，其他批注留在本机。' }))
    await panel.press({ text: '关闭并移除 Git 卡片' })
    assert.deepEqual(calls, [true, false].map(enabled => ({
      workspaceId: 'ws-1', branch: 'main', storageDir: '.orca-reviews', enabled
    })))
    assert.equal(panel.errors.length, 0)
  } finally {
    panel.unmount()
  }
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
    const scope = { workspaceId: 'ws-1', branch: 'main', storageDir: '.orca-reviews', threadId: snap.threads[0].id, expectedUpdatedAt: snap.threads[0].updatedAt }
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


test('supports editing threads and replies, reply-and-resolve with note, conflict merge, migration, native edit actions, and export', async () => {
  const snap = makeSnapshot()
  snap.gitStatusByThread = { [snap.threads[0].id]: 'untracked' }
  snap.issues = [{ path: '.orca-reviews/threads/thr_conflict.json', reason: 'invalidJson', conflict: true }]
  snap.missingFiles = ['docs/old.md']
  snap.nativeReview = {
    enabled: true,
    shown: 1,
    edited: 1,
    editedThreads: [{ threadId: snap.threads[0].id, filePath: 'docs/spec.md', editVersion: 'captured-edit' }],
    skippedImports: [{ filePath: 'docs/huge.md', reason: 'tooLarge' }]
  }

  const calls: Record<string, unknown[]> = {
    updateThread: [],
    updateReply: [],
    addReply: [],
    setStatus: [],
    previewConflict: [],
    resolveConflict: [],
    migrateFilePath: [],
    resolveNativeEdit: []
  }

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
    results: {
      'files.saveAs': { status: 'saved' }
    },
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.updateThread': (input) => {
        calls.updateThread.push(input)
        return { thread: snap.threads[0] }
      },
      'notes.updateReply': (input) => {
        calls.updateReply.push(input)
        return { thread: snap.threads[0] }
      },
      'notes.addReply': (input) => {
        calls.addReply.push(input)
        return { thread: snap.threads[0], replyId: 'rep_resolved' }
      },
      'notes.setStatus': (input) => {
        calls.setStatus.push(input)
        return { thread: snap.threads[0] }
      },
      'notes.previewConflict': input => {
        calls.previewConflict.push(input)
        return { thread: snap.threads[0], version: 'original-conflict' }
      },
      'notes.resolveConflict': (input) => {
        calls.resolveConflict.push(input)
        return { thread: snap.threads[0] }
      },
      'notes.previewMigration': input => ({
        ...input, digest: 'target-hash',
        items: [{ id: 'thr_123', version: 'before', location: { startLine: 1, endLine: 1, confidence: 'exact' },
          quote: 'Hello', excerpt: 'Hello world' }]
      }),
      'notes.migrateFilePath': (input) => {
        calls.migrateFilePath.push(input)
        return { migrated: 1, results: [{ id: 'thr_123', status: 'moved' }] }
      },
      'notes.resolveNativeEdit': (input) => {
        calls.resolveNativeEdit.push(input)
        return { enabled: true, shown: 1, edited: 0 }
      }
    }
  })

  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    // Git uncommitted badge & native warnings visible
    assert.ok(panel.find({ text: '待提交 1 条' }))
    assert.ok(panel.find({ text: '未提交' }))
    assert.ok(panel.find({ text: /docs\/huge\.md.*2 MiB/ }))

    // Edit main thread (textarea is pre-filled with existing body; typing appends to it)
    await panel.press(panel.findAll({ label: '编辑批注' })[0])
    await panel.type({ label: '输入你的批注意见…' }, '补充说明')
    await panel.press({ text: '保存' })
    assert.deepEqual(calls.updateThread[0], {
      expectedBody: snap.threads[0].body,
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      threadId: snap.threads[0].id,
      body: '需要确认并发回复的合并方式。补充说明'
    })

    // Edit reply
    await panel.press({ label: '编辑回复' })
    await panel.type({ label: '输入你的批注意见…' }, '补充细节')
    await panel.press({ text: '保存' })
    assert.deepEqual(calls.updateReply[0], {
      expectedBody: snap.threads[0].replies[0].body,
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      threadId: snap.threads[0].id,
      replyId: snap.threads[0].replies[0].id,
      body: '按 reply.id 合并即可避免丢数据。补充细节'
    })

    // Reply and resolve in one click
    await panel.press(panel.findAll({ text: '回复' })[0])
    await panel.type({ label: '回复 alice' }, '已按要求修改完成')
    await panel.press({ text: '回复并解决' })
    assert.deepEqual(calls.addReply[0], {
      requestId: requestIdOf(calls.addReply[0]),
      resolve: true,
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      threadId: snap.threads[0].id,
      parentId: null,
      body: '已按要求修改完成'
    })
    assert.deepEqual(calls.setStatus, [])

    // Cancellation never writes. Confirmation is tied to the previewed file.
    await panel.press({ text: '预览合并结果' })
    assert.equal(calls.previewConflict.length, 1)
    await panel.press({ text: '取消' })
    assert.deepEqual(calls.resolveConflict, [])
    await panel.press({ text: '预览合并结果' })
    await panel.press({ text: '确认写入合并结果' })
    assert.deepEqual(calls.resolveConflict[0], {
      expectedVersion: 'original-conflict',
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      path: '.orca-reviews/threads/thr_conflict.json'
    })

    // A refresh must never implicitly select the first file.
    assert.equal(panel.find({ text: '迁移批注' })?.disabled, true)
    await panel.select({ label: '选择新文档路径' }, 'docs/spec.md')
    await panel.press({ text: '迁移批注' })
    assert.equal(calls.migrateFilePath.length, 0)
    assert.ok(panel.find({ text: 'Hello world' }))
    await panel.press({ text: '确认迁移' })
    assert.deepEqual(calls.migrateFilePath[0], {
      digest: 'target-hash', items: [{ id: 'thr_123', version: 'before' }],
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      fromFilePath: 'docs/old.md',
      toFilePath: 'docs/spec.md'
    })

    // Resolve locally edited native card
    await panel.press({ text: '同步到 Git' })
    assert.deepEqual(calls.resolveNativeEdit[0], {
      expectedEdit: 'captured-edit',
      workspaceId: 'ws-1',
      branch: 'main',
      storageDir: '.orca-reviews',
      threadId: snap.threads[0].id,
      action: 'push'
    })

    // Export Markdown summary via files.saveAs
    await panel.press({ label: '导出摘要' })
    const saved = host.callsOf('files.saveAs') as { suggestedName: string; data: string }[]
    assert.equal(saved.length, 1)
    assert.equal(saved[0].suggestedName, 'demo-repo-review-notes.md')
    assert.ok(saved[0].data.includes('docs/spec.md'))
    assert.equal(panel.errors.length, 0)
    assert.equal(panel.warnings.length, 0)
  } finally {
    panel.unmount()
  }
})

test('520 threads, 520 authors and 300 files stay navigable with full-result search and export', async () => {
  const snap = makeSnapshot()
  const first = snap.threads[0]
  snap.threads = Array.from({ length: 520 }, (_, n) => ({
    ...first, id: 'thread_' + n, author: { name: 'reviewer' + n },
    filePath: 'docs/document' + n + '.md', body: '正文编号 ' + n, replies: []
  }))
  snap.authors = snap.threads.map(thread => thread.author.name)
  snap.counts = { total: 520, open: 520, resolved: 0, replies: 0 }
  snap.markdownFiles = Array.from({ length: 300 }, (_, n) => ({
    ...snap.markdownFiles[0], fileName: 'document' + n + '.md', relativePath: snap.threads[n].filePath
  }))
  const host = mockHost({
    requests: { 'notes.getSnapshot': () => ({ ...snap }) },
    results: { 'files.saveAs': { status: 'saved' } }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    const search = { label: '搜索批注、摘录、回复或作者…' }
    assert.ok(panel.find({ text: '正文编号 0' }))
    assert.equal(panel.find({ text: '正文编号 519' }), null)
    await panel.press({ text: '下一页' })
    assert.ok(panel.find({ text: '正文编号 8' }))
    await panel.press({ label: '导出摘要' })
    await panel.type(search, '正文编号 519')
    assert.ok(panel.find({ text: '正文编号 519' }))
    await panel.press({ label: '导出摘要' })
    const saved = host.callsOf('files.saveAs') as { data: string }[]
    assert.equal(saved[0].data.match(/^- \[ \]/gm)?.length, 520)
    assert.ok(saved[0].data.includes('正文编号 519'))
    assert.equal(saved[1].data.match(/^- \[ \]/gm)?.length, 1)
    assert.ok(saved[1].data.includes('正文编号 519'))
    await panel.press({ text: '重置筛选' })
    await panel.press({ label: '搜索与筛选' })
    await panel.type({ label: /^作者 ·/ }, 'reviewer519')
    await panel.select({ label: '作者' }, 'reviewer519')
    assert.ok(panel.find({ text: '正文编号 519' }))
    snap.threads.pop()
    snap.authors.pop()
    await panel.post('notes.changed', { reason: 'external' })
    assert.ok(panel.find({ label: '没有符合筛选条件的批注' }))
    assert.equal(panel.find({ label: '导出摘要' }), null)
    await panel.press({ text: '重置筛选' })
    await panel.select({ label: 'Git 协作批注' }, 'files')
    assert.ok(panel.find({ label: 'document0.md' }))
    for (let page = 1; page < 12; page++) await panel.press({ text: '下一页' })
    assert.ok(panel.find({ label: 'document299.md' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  } finally {
    await panel.unmount()
  }
})

test('a match at the end of 250 replies opens its page with the original reply number', async () => {
  const snap = makeSnapshot()
  const thread = snap.threads[0]
  const reply = thread.replies[0]
  thread.replies = Array.from({ length: 250 }, (_, n) => ({
    ...reply, id: 'reply_' + String(n).padStart(3, '0'), body: '回复编号 ' + n
  }))
  snap.counts.replies = 250
  const panel = await mount(panelModule, {
    host: mockHost({ requests: { 'notes.getSnapshot': () => snap } }), locale: 'zh-CN'
  })
  try {
    assert.ok(panel.find({ text: '回复编号 0' }))
    await panel.press({ text: '下一页' })
    assert.ok(panel.find({ text: '回复编号 5' }))
    await panel.type({ label: '搜索批注、摘录、回复或作者…' }, '回复编号 249')
    assert.ok(panel.find({ testId: 'reply_249' })?.text.includes('#250'))
    assert.ok(panel.find({ text: '回复编号 249' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('a timed-out reply retains the draft and submission ID after the resolved snapshot arrives', async () => {
  const snap = makeSnapshot()
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.addReply': input => {
        calls.push(input)
        if (calls.length === 1) throw hostError('timeout', 'Lost response')
        return { thread: snap.threads[0], replyId: 'same-reply' }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ text: '回复' })[0])
    await panel.type({ label: '回复 alice' }, '已通过')
    await panel.press(panel.findAll({ text: '回复' })[2])
    assert.equal(panel.valueOf({ label: '回复 alice' }), '已通过')
    await panel.press({ text: '回复并解决' })
    assert.ok(panel.find({ text: 'Lost response' }))
    snap.threads[0].status = 'resolved'
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.valueOf({ label: '回复 alice' }), '已通过')
    await panel.press({ text: '发送回复' })
    assert.equal(calls.length, 2)
    assert.equal(requestIdOf(calls[0]), requestIdOf(calls[1]))
    assert.equal(panel.find({ label: '回复 alice' }), null)
    assert.deepEqual(panel.errors, [])
  } finally {
    await panel.unmount()
  }
})

test('stale edits retain the draft until the reviewer checks the new text and explicitly rebases', async () => {
  const snap = makeSnapshot()
  const changes: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.updateThread': input => {
        changes.push(input)
        return { thread: snap.threads[0] }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ label: '编辑批注' })[0])
    const input = { label: '输入你的批注意见…' }
    await panel.type(input, '我的修订', { replace: true })
    snap.threads[0] = { ...snap.threads[0], body: '同事修订' }
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.valueOf(input), '我的修订')
    assert.ok(panel.find({ text: '同事修订' }))
    assert.equal(panel.find({ text: '保存' })?.disabled, true)
    await panel.submit(input)
    assert.deepEqual(changes, [])
    await panel.press({ text: '已核对新版，继续编辑' })
    await panel.type(input, '与同事修订')
    await panel.press({ text: '保存' })
    assert.deepEqual(changes, [{
      workspaceId: snap.workspaceId, storageDir: snap.storageDir, branch: snap.branch,
      threadId: snap.threads[0].id, expectedBody: '同事修订', body: '我的修订与同事修订'
    }])
    assert.deepEqual(panel.errors, [])
  } finally {
    await panel.unmount()
  }
})


test('editing a long card across sections preserves both off-screen text and emoji at the boundary', async () => {
  const snap = makeSnapshot()
  const original = '首'.repeat(5999) + '📝' + '中'.repeat(6000) + '尾'.repeat(5800)
  snap.threads[0].body = original
  const writes: { body: string; expectedBody?: string }[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.updateThread': input => {
        writes.push(input)
        return { thread: snap.threads[0] }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ label: '编辑批注' })[0])
    const field = { label: '输入你的批注意见…' }
    assert.equal(panel.valueOf(field), '首'.repeat(5999) + '📝')
    await panel.type(field, '新内容')
    await panel.press({ text: '下一页' })
    assert.equal(panel.valueOf(field), '中'.repeat(6000))
    await panel.press({ text: '下一页' })
    await panel.type(field, '完成')
    await panel.press({ text: '保存' })
    assert.equal(writes[0].expectedBody, original)
    assert.equal(writes[0].body, original.replace('📝', '📝新内容') + '完成')
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.errors, [])
  } finally {
    await panel.unmount()
  }
})

test('only-uncommitted remains empty after the last commit and ignored notes are not exported', async () => {
  const snap = makeSnapshot()
  snap.gitStatusByThread = {
    [snap.threads[0].id]: 'staged', [snap.threads[1].id]: 'ignored', removed_thread: 'deleted'
  }
  const panel = await mount(panelModule, {
    host: mockHost({ requests: { 'notes.getSnapshot': () => ({ ...snap }) } }), locale: 'zh-CN'
  })
  try {
    assert.ok(panel.find({ text: '已暂存' }))
    assert.ok(panel.find({ text: '已被 Git 忽略' }))
    assert.ok(panel.find({ text: /待提交的删除.*removed_thread\.json/ }))
    await panel.press({ label: '搜索与筛选' })
    await panel.toggle({ label: '仅看未提交' })
    assert.equal(panel.find({ text: snap.threads[1].body }), null)
    snap.gitStatusByThread = {}
    await panel.post('notes.changed', { reason: 'external' })
    assert.ok(panel.find({ label: '没有符合筛选条件的批注' }))
    assert.equal(panel.find({ label: '导出摘要' }), null)
    await panel.toggle({ label: '仅看未提交' })
    assert.ok(panel.find({ text: snap.threads[1].body }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})


test('a blocked native edit can be saved locally, but cannot overwrite Git or be silently discarded', async () => {
  const snap = makeSnapshot()
  const thread = snap.threads[0]
  const item = { threadId: thread.id, filePath: thread.filePath, editVersion: 'reviewed', blocked: 'truncated' as const }
  snap.nativeReview = { enabled: true, shown: 0, edited: 1, editedThreads: [item] }
  const writes: unknown[] = []
  const reads: unknown[] = []
  const body = '[Git · alice] My private edit\n↳ bob  summary'
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.readNativeEdit': input => { reads.push(input); return { body } },
      'notes.resolveNativeEdit': input => {
        writes.push(input)
        return { enabled: true, shown: 1, edited: 0 }
      }
    },
    results: { 'files.saveAs': { status: 'saved' } }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    assert.equal(panel.find({ text: '同步到 Git' })?.disabled, true)
    assert.equal(reads.length, 0)
    await panel.press({ text: '恢复 Git 卡片' })
    assert.deepEqual(writes, [])
    assert.ok(panel.find({ text: '确认恢复' }))
    await panel.press({ text: '关闭对照' })
    assert.deepEqual(writes, [])
    snap.nativeReview = {
      enabled: true, shown: 0, edited: 1, editedThreads: [{ ...item, blocked: 'unavailable' }]
    }
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.find({ text: '恢复 Git 卡片' })?.disabled, true)
    await panel.press({ text: '核对本机副本' })
    assert.equal(panel.find({ text: '确认恢复' }), null)
    assert.equal(JSON.stringify(panel.persisted).includes('My private edit'), false)
    await panel.press({ text: '另存本机副本' })
    const copies = host.callsOf('files.saveAs') as { data: string }[]
    assert.equal(copies.length, 1)
    assert.equal(copies[0].data, body)
    assert.deepEqual(writes, [])
    snap.nativeReview = { enabled: true, shown: 0, edited: 1, editedThreads: [{ ...item, editVersion: 'newer' }] }
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.find({ text: '另存本机副本' }), null)
    await panel.press({ text: '恢复 Git 卡片' })
    await panel.press({ text: '确认恢复' })
    assert.deepEqual(writes, [{
      workspaceId: snap.workspaceId, storageDir: snap.storageDir, branch: snap.branch,
      threadId: thread.id, expectedEdit: 'newer', action: 'restore'
    }])
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})


test('drafts are isolated in memory by branch and recoverable after filtering or target removal', async () => {
  let snap = makeSnapshot()
  const host = mockHost({
    requests: { 'notes.getSnapshot': () => ({ ...snap }) },
    results: { 'files.saveAs': { status: 'saved' } }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    const branch = async (name: string) => {
      snap = { ...snap, branch: name }
      await panel.emit('workspace.changed', {
        context: { workspaceId: 'ws-1', displayName: 'demo-repo', branch: name, terminals: [] }
      })
    }
    const field = { label: '回复 #1 bob' }
    await panel.press(panel.findAll({ text: '回复' })[1])
    await panel.type(field, 'main branch draft')
    await branch('feature')
    assert.equal(panel.find(field), null)
    await panel.press(panel.findAll({ text: '回复' })[1])
    await panel.type(field, 'separate branch draft')
    await branch('main')
    assert.equal(panel.valueOf(field), 'main branch draft')
    await panel.type({ label: '搜索批注、摘录、回复或作者…' }, '不存在的批注')
    assert.equal(panel.find(field), null)
    await panel.press({ text: '返回草稿' })
    assert.equal(panel.valueOf(field), 'main branch draft')
    await branch('feature')
    assert.equal(panel.valueOf(field), 'separate branch draft')
    snap.threads[0] = { ...snap.threads[0], replies: [] }
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.find({ text: '发送回复' }), null)
    await panel.press({ text: '另存草稿' })
    const copies = host.callsOf('files.saveAs') as { data: string }[]
    assert.equal(copies[0].data, 'separate branch draft')
    await panel.press({ text: '取消' })
    await panel.press(panel.findAll({ text: '回复' })[0])
    assert.equal(panel.valueOf({ label: '回复 alice' }), '')
    assert.equal(JSON.stringify(panel.persisted).includes('branch draft'), false)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('explicit local drafts survive remount, stay branch-scoped and clear only after successful posting', async () => {
  const snap = makeSnapshot()
  const posts: unknown[] = []
  let fail = true
  const host = mockHost({
    capabilities: ['storage:own'],
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.addReply': input => {
        posts.push(input)
        if (fail) throw hostError('timeout', 'Try again')
        return { thread: snap.threads[0], replyId: 'rep_saved' }
      }
    }
  })
  let panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ text: '回复' })[1])
    await panel.type({ label: '回复 #1 bob' }, 'Draft kept on my device')
    assert.ok(!JSON.stringify(panel.persisted).includes('Draft kept on my device'))
    await panel.press({ text: '存为本机草稿' })
    assert.ok(panel.find({ text: 'Draft kept on my device' }))
    assert.equal(posts.length, 0)
    assert.ok(JSON.stringify(host.data().storage).includes('Draft kept on my device'))
    await panel.unmount()
    snap.branch = 'other'
    panel = await mount(panelModule, { host, locale: 'zh-CN' })
    await panel.press({ text: '本机草稿' })
    assert.equal(panel.find({ text: 'Draft kept on my device' }), null)
    assert.ok(panel.find({ text: '当前分支暂无本机草稿。' }))
    snap.branch = 'main'
    await panel.post('notes.changed', { reason: 'workspace' })
    await panel.press({ text: '本机草稿' })
    await panel.press({ text: '继续撰写' })
    assert.equal(panel.valueOf({ label: '回复 #1 bob' }), 'Draft kept on my device')
    await panel.press({ text: '发送回复' })
    assert.ok(JSON.stringify(host.data().storage).includes('Draft kept on my device'))
    fail = false
    await panel.press({ text: '发送回复' })
    assert.deepEqual(posts[0], posts[1])
    assert.ok(!JSON.stringify(host.data().storage).includes('Draft kept on my device'))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('edit and document drafts coexist, support confirmed deletion and retain stale edit protection', async () => {
  const snap = makeSnapshot()
  const host = mockHost({
    capabilities: ['storage:own'],
    requests: { 'notes.getSnapshot': () => ({ ...snap }) }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ label: '编辑批注' })[0])
    await panel.type({ label: '输入你的批注意见…' }, 'Edit draft', { replace: true })
    await panel.press({ text: '存为本机草稿' })
    await panel.select({ label: 'Git 协作批注' }, 'files')
    await panel.press({ text: '添加文档批注' })
    await panel.type({ label: '新建协作批注' }, 'File draft')
    await panel.press({ text: '存为本机草稿' })
    assert.equal(panel.findAll({ text: '继续撰写' }).length, 2)
    await panel.press(panel.findAll({ text: '继续撰写' })[0])
    assert.equal(panel.valueOf({ label: '新建协作批注' }), 'File draft')
    await panel.press({ text: '取消' })
    await panel.press({ text: '本机草稿' })
    await panel.press(panel.findAll({ text: '删除草稿' })[0])
    assert.equal(panel.findAll({ text: '继续撰写' }).length, 2)
    await panel.press({ text: '确认删除草稿' })
    snap.threads[0].body = 'New version on disk'
    await panel.post('notes.changed', { reason: 'external' })
    await panel.press({ text: '继续撰写' })
    assert.ok(panel.find({ text: '已核对新版，继续编辑' }))
    assert.equal(panel.valueOf({ label: '输入你的批注意见…' }), 'Edit draft')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('source preview filters ambiguous matches and sends only a confirmed occurrence to the worker', async () => {
  const snap = makeSnapshot()
  snap.threads[0].currentLocation = { confidence: 'ambiguous', startLine: 8, endLine: 8 }
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.previewLocation': input => ({
        threadId: input.threadId, filePath: snap.threads[0].filePath, version: 'review1', digest: 'doc1',
        current: snap.threads[0].currentLocation!, context: 'L8  old text', total: 2, page: 0,
        candidates: [8, 11].map(line => ({ start: line * 5, end: line * 5 + 3, line, endLine: line, excerpt: 'line ' + line }))
      }),
      'notes.reanchor': input => { calls.push(input); return { thread: snap.threads[0] } }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ label: '搜索与筛选' })
    await panel.select({ label: '原文定位' }, 'ambiguous')
    assert.equal(panel.findAll({ text: '核对原文' }).length, 1)
    await panel.press({ text: '核对原文' })
    assert.equal(panel.valueOf({ label: '当前位置附近' }), 'L8  old text')
    assert.equal(panel.find({ text: '确认重新关联' }), null)
    await panel.press(panel.findAll({ text: /^选中此处/ })[1])
    assert.equal(calls.length, 0)
    await panel.press({ text: '确认重新关联' })
    assert.deepEqual(calls[0], {
      workspaceId: 'ws-1', storageDir: '.orca-reviews', branch: 'main',
      threadId: snap.threads[0].id, filePath: 'docs/spec.md', version: 'review1', digest: 'doc1', start: 55, end: 58
    })
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('sharing preview, Git file selection and redaction match the bytes passed to saveAs', async () => {
  const snap = makeSnapshot()
  const first = snap.threads[0]
  const path = '.orca-reviews/threads/' + first.id + '.json'
  snap.gitChanges = [
    { id: first.id, code: 'MM', path, staged: true, unstaged: true, status: 'modified' },
    { id: 'thr_removed', code: ' D', path: 'removed.json', staged: false, unstaged: true, status: 'deleted' }
  ]
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.gitDiff': input => ({ text: input.staged ? 'cached' : 'working', truncated: false })
    },
    results: { 'files.saveAs': { status: 'saved' } }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: '分享预览' })
    for (const label of ['隐藏作者和负责人', '隐藏引用和原句', '仅含未解决批注']) await panel.toggle({ label })
    const preview = String(panel.valueOf({ label: '导出正文（可选中复制）' }))
    assert.ok(preview.includes(first.id) && !preview.includes(snap.threads[1].id))
    assert.ok(!preview.includes('alice') && !preview.includes('bob') && !preview.includes(first.anchor.exact))
    await panel.press({ text: '保存预览内容' })
    assert.equal((host.callsOf('files.saveAs')[0] as { data: string }).data, preview)
    await panel.select({ label: 'Git 协作批注' }, 'git')
    await panel.select({ label: 'Git 状态分组' }, 'staged')
    assert.ok(!panel.find({ label: 'removed.json' }))
    await panel.press({ text: '查看暂存差异' })
    assert.equal(panel.valueOf({ label: 'Git 差异（可选中复制）' }), 'cached')
    await panel.press({ text: '查看差异' })
    assert.equal(panel.valueOf({ label: 'Git 差异（可选中复制）' }), 'working')
    await panel.toggle({ label: path })
    assert.equal(panel.valueOf({ label: '选中路径（可选中复制）' }), path)
    const gitPreview = String(panel.valueOf({ label: '导出正文（可选中复制）' }))
    assert.ok(gitPreview.includes(first.id) && !gitPreview.includes('removed.json'))
    await panel.press({ text: '导出所选' })
    assert.equal((host.callsOf('files.saveAs')[1] as { data: string }).data, gitPreview)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('pulled replies arrive once, local per-reply reading survives remount and does not follow a branch switch', async () => {
  const snap = makeSnapshot()
  const host = mockHost({ requests: { 'notes.getSnapshot': () => ({ ...snap }) } })
  let panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    assert.ok(panel.find({ text: '未读消息 (0)' }))
    const thread = snap.threads[0]
    const old = thread.replies[0]
    thread.replies.push(
      { ...old, id: 'rep_new_001', body: 'New message A' },
      { ...old, id: 'rep_new_002', body: 'New message B' },
      { ...old, id: 'rep_self', author: snap.currentAuthor, body: 'My reply' }
    )
    await panel.post('notes.changed', { reason: 'external' })
    await panel.press({ text: '未读消息 (2)' })
    assert.equal(panel.findAll({ text: '读过这条回复' }).length, 2)
    await panel.press(panel.findAll({ text: '读过这条回复' })[0])
    assert.ok(panel.find({ text: '未读消息 (1)' }))
    const persisted = panel.persisted
    assert.ok(!JSON.stringify(persisted).includes('New message A'))
    await panel.unmount()
    panel = await mount(panelModule, { host, locale: 'zh-CN', persisted })
    assert.ok(panel.find({ text: '未读消息 (1)' }))
    snap.branch = 'new-feature'
    await panel.post('notes.changed', { reason: 'workspace' })
    assert.ok(panel.find({ text: '未读消息 (0)' }))
    snap.branch = 'main'
    await panel.post('notes.changed', { reason: 'workspace' })
    assert.ok(panel.find({ text: '未读消息 (1)' }))
    await panel.press({ text: '将当前结果标为已读' })
    assert.ok(panel.find({ text: '未读消息 (0)' }))
    await panel.press(panel.findAll({ text: '标为未读' })[0])
    await panel.press({ text: '标为已读' })
    assert.ok(panel.find({ text: '未读消息 (0)' }))
    const names = host.callsOf('plugin.request').map(input => (input as { name: string }).name)
    assert.ok(names.every(name => name === 'notes.getSnapshot'))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('owner assignment uses the selected identity, independent filters, next task and stale form protection', async () => {
  const snap = makeSnapshot()
  const me = { name: 'Alice', email: 'me@example.org' }
  snap.currentAuthor = me
  const [first, second] = snap.threads
  first.author = { name: me.name, email: 'other@example.org' }
  second.author = me
  second.status = 'open'
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.setTriage': input => {
        saved.push(input)
        first.schemaVersion = 2
        first.review = { updatedAt: first.updatedAt, triage: [{
          ...input, id: 'evt_transfer', at: first.updatedAt, by: first.author
        }] }
        return { thread: first }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    assert.ok(panel.find({ text: '我的待办 (1)' }))
    await panel.press(panel.findAll({ text: '负责人和分类' })[0])
    await panel.select({ label: '负责人' }, 'email:me@example.org')
    await panel.select({ label: '批注分类' }, 'blocker')
    await panel.press({ text: '保存负责人和分类' })
    assert.deepEqual(saved[0], {
      workspaceId: 'ws-1', storageDir: '.orca-reviews', branch: 'main',
      threadId: first.id, expectedUpdatedAt: first.updatedAt, category: 'blocker', assignee: me
    })
    assert.ok(panel.find({ text: '新分配' }))
    assert.ok(panel.find({ text: '我的待办 (2)' }))
    await panel.press({ text: '下一条待处理' })
    assert.ok(panel.find({ text: first.body }))
    assert.equal(panel.find({ text: second.body }), null)
    await panel.press({ text: '下一条待处理' })
    assert.ok(panel.find({ text: second.body }))
    assert.equal(panel.find({ text: first.body }), null)
    await panel.press({ text: '查看全部待办' })
    await panel.press({ label: '搜索与筛选' })
    await panel.select({ label: '与我相关' }, 'assigned')
    assert.equal(panel.find({ text: second.body }), null)
    await panel.select({ label: '批注分类' }, 'blocker')
    assert.ok(panel.find({ text: first.body }))
    await panel.select({ label: '负责人' }, 'email:other@example.org')
    assert.ok(panel.find({ label: '没有符合筛选条件的批注' }))
    await panel.press({ text: '重置筛选' })
    await panel.press({ label: '搜索与筛选' })
    await panel.press(panel.findAll({ text: '负责人和分类' })[0])
    await panel.select({ label: '负责人' }, 'custom')
    await panel.type({ label: '负责人姓名' }, 'External reviewer')
    first.updatedAt = '2026-12-29T00:00:00Z'
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.find({ text: '保存负责人和分类' })?.disabled, true)
    assert.equal(saved.length, 1)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('incremental panel selects a local base, displays changes, scopes review notes and refuses an advanced HEAD', async () => {
  const snap = makeSnapshot()
  const hash = 'a'.repeat(40)
  let head = 'b'.repeat(40)
  const commits = () => [{ hash: head, subject: 'second' }, { hash, subject: 'original' }]
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.recentRevisions': () => ({ commits: commits() }),
      'notes.compare': input => ({
        base: input.base, head, warnings: [], reopenedIds: [snap.threads[1].id],
        files: [{ path: snap.threads[0].filePath, status: 'M', threadIds: snap.threads.map(th => th.id),
          affectedIds: [snap.threads[0].id], ranges: [{ oldStart: 1, oldCount: 1, start: 1, count: 2 }] }]
      }),
      'notes.documentDiff': () => ({ text: '-Before\n+After', truncated: false })
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: '增量复审' })
    await panel.press({ text: '读取最近提交' })
    await panel.select({ label: '最近提交' }, hash)
    await panel.press({ text: '比较变动' })
    assert.ok(panel.find({ text: 'L1 → L1–2' }))
    await panel.press({ text: '查看差异' })
    assert.equal(panel.valueOf({ label: '文档变动（可选中复制）' }), '-Before\n+After')
    await panel.select({ label: '复审范围' }, 'changedLines')
    assert.ok(panel.find({ text: snap.threads[0].body }))
    assert.equal(panel.find({ text: snap.threads[1].body }), null)
    await panel.select({ label: '复审范围' }, 'reopened')
    assert.ok(panel.find({ text: snap.threads[1].body }))
    assert.equal(panel.find({ text: snap.threads[0].body }), null)
    head = 'c'.repeat(40)
    await panel.press({ text: '记录本次复审提交' })
    assert.ok(!JSON.stringify(panel.persisted).includes(head))
    assert.ok(panel.find({ text: 'HEAD 已变化，请重新比较。' }))
    await panel.press({ text: '比较变动' })
    await panel.press({ text: '记录本次复审提交' })
    assert.ok(JSON.stringify(panel.persisted).includes(head))
    assert.ok(panel.find({ text: '已记录复审提交 cccccccccccc' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('suggestions show a concrete change and require a separate decision, with stale acceptance disabled', async () => {
  const snap = makeSnapshot()
  const thread = snap.threads[0]
  const updates: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.suggestionSource': input => ({
        threadId: input.threadId, version: 'v1', original: 'Old text', binding: 'source', digest: 'document'
      }),
      'notes.addSuggestion': input => {
        updates.push(input)
        thread.schemaVersion = 2
        thread.review = { updatedAt: thread.updatedAt, suggestions: [{
          ...input, by: snap.currentAuthor, at: thread.updatedAt, origin: 'reviewer', id: 'sug_new', status: 'proposed'
        }] }
        return { thread }
      },
      'notes.decideSuggestion': input => {
        updates.push(input)
        return { thread }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press(panel.findAll({ text: '修改建议' })[0])
    await panel.press({ text: '提出修改建议' })
    assert.equal(panel.valueOf({ label: '原句' }), 'Old text')
    await panel.type({ label: '建议文字' }, 'Rewritten text', { replace: true })
    await panel.type({ label: '修改理由' }, 'Clearer')
    assert.equal(panel.valueOf({ label: '前后差异' }), '- Old text\n+ Rewritten text')
    assert.equal(updates.length, 0)
    await panel.press({ text: '发布修改建议' })
    assert.equal(updates.length, 1)
    await panel.press({ text: '采纳' })
    assert.equal(updates.length, 1)
    await panel.press({ text: '取消' })
    thread.staleSuggestionIds = ['sug_new']
    await panel.post('notes.changed', { reason: 'external' })
    assert.equal(panel.find({ text: '采纳' })?.disabled, true)
    await panel.press({ text: '拒绝' })
    await panel.press({ text: '确认决定' })
    assert.equal((updates[1] as { status: string }).status, 'rejected')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('AI collaboration requires explicit scope, preview and launch consent, then approves only individual validated results', async () => {
  const snap = makeSnapshot()
  const first = snap.threads[0]
  const sent: unknown[] = []
  const previews: unknown[] = []
  const actions: unknown[] = []
  const record = { threadId: first.id, version: 'v3' }
  const preview = { agent: 'codex' as const, token: 'ticket', prompt: 'This exact preview', records: [record], canLaunch: true }
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.previewAI': input => { previews.push(input); return preview },
      'notes.launchAI': input => { sent.push(input); return { terminalId: 'fake' } },
      'notes.applyAI': input => { actions.push(input); return { thread: first } }
    },
    results: { 'files.saveAs': { status: 'saved' } }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: 'AI 协作' })
    assert.equal(panel.find({ text: '生成任务预览' })?.disabled, true)
    await panel.toggle({ label: new RegExp('^' + first.id) })
    await panel.press({ text: '生成任务预览' })
    const scope = { workspaceId: 'ws-1', storageDir: '.orca-reviews', branch: 'main' }
    assert.deepEqual(previews, [{ ...scope, threadIds: [first.id], intent: 'review', agent: 'codex',
      includeReplies: false, includePaths: false, includeQuotes: false }])
    assert.equal(panel.valueOf({ label: '完整任务（可选中复制）' }), preview.prompt)
    await panel.press({ text: '另存任务文本' })
    assert.equal((host.callsOf('files.saveAs')[0] as { data: string }).data, preview.prompt)
    assert.equal(panel.find({ text: '确认启动 codex' })?.disabled, true)
    assert.deepEqual(sent, [])
    await panel.toggle({ label: '允许所选助手接收以上内容并在当前工作区运行' })
    assert.deepEqual(sent, [])
    await panel.press({ text: '确认启动 codex' })
    assert.deepEqual(sent, [{ ...scope, token: 'ticket', confirmed: true }])
    assert.equal(panel.find({ text: '确认启动 codex' }), null)
    const field = { label: '粘贴助手返回的 JSON' }
    await panel.type(field, '{"items":[{"kind":"command","run":"invalid"}]}')
    await panel.press({ text: '核对返回结果' })
    assert.equal(panel.find({ text: '确认发布此回复' }), null)
    const result = { ...record, kind: 'reply', body: 'Check the claim.' }
    await panel.type(field, JSON.stringify({ items: [result] }), { replace: true })
    await panel.press({ text: '核对返回结果' })
    assert.equal(panel.valueOf({ label: '待发布内容' }), '[AI 辅助] Check the claim.')
    assert.deepEqual(actions, [])
    await panel.press({ text: '确认发布此回复' })
    assert.deepEqual(actions, [{ ...scope, token: preview.token, confirmed: true, result }])
    assert.equal(panel.find({ text: '确认发布此回复' }), null)
    assert.ok(!JSON.stringify(panel.persisted).includes(result.body))
    assert.ok(!JSON.stringify(panel.persisted).includes(preview.prompt))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  } finally {
    await panel.unmount()
  }
})

test('copy-only AI handoff supports suggestion review without a launch and drops preview state when switching branches', async () => {
  const snap = makeSnapshot()
  const first = snap.threads[0]
  const record = { threadId: first.id, version: 'v3', original: 'old' }
  const actions: unknown[] = []
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => ({ ...snap }),
      'notes.previewAI': input => ({
        token: 'copy-only', agent: input.agent, prompt: 'Manual task', canLaunch: false, records: [record]
      }),
      'notes.applyAI': input => { actions.push(input); return { thread: first } }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: 'AI 协作' })
    await panel.toggle({ label: new RegExp('^' + first.id) })
    await panel.select({ label: '协作任务' }, 'rewrite')
    await panel.toggle({ label: '包含原文引用' })
    await panel.press({ text: '生成任务预览' })
    assert.equal(panel.find({ text: '确认启动 codex' }), null)
    const result = { ...record, kind: 'suggestion', replacement: 'new', reason: 'specific change' }
    await panel.type({ label: '粘贴助手返回的 JSON' }, JSON.stringify({ items: [result] }))
    await panel.press({ text: '核对返回结果' })
    assert.equal(panel.valueOf({ label: '前后差异' }), '- old\n+ new')
    assert.deepEqual(actions, [])
    await panel.press({ text: '确认保存此建议' })
    assert.equal(actions.length, 1)
    snap.branch = 'feature'
    await panel.post('notes.changed', { reason: 'workspace' })
    assert.ok(!JSON.stringify(panel.tree()).includes('Manual task'))
    assert.ok(!JSON.stringify(panel.tree()).includes('specific change'))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('a new suggestion can be read separately without clearing an unread reply or changing the thread', async () => {
  const snap = makeSnapshot()
  const host = mockHost({ requests: { 'notes.getSnapshot': () => snap } })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    const thread = snap.threads[0]
    thread.schemaVersion = 2
    thread.replies.push({ ...thread.replies[0], id: 'rep_fresh', body: 'Please check the new proposal.' })
    thread.review = {
      updatedAt: thread.updatedAt,
      suggestions: [{
        id: 'sug_new', binding: 'a'.repeat(64), by: thread.author, at: thread.updatedAt, origin: 'reviewer',
        original: thread.anchor.exact, replacement: '新合并规则', reason: '清晰', status: 'proposed'
      }]
    }
    const original = JSON.stringify(snap)
    await panel.post('notes.changed', { reason: 'external' })
    await panel.press({ text: '未读消息 (2)' })
    await panel.press({ text: '修改建议 (1)' })
    assert.equal(panel.valueOf({ label: '原句' }), thread.anchor.exact)
    await panel.press({ text: '读过这条建议' })
    assert.ok(panel.find({ text: '未读消息 (1)' }))
    assert.equal(panel.find({ text: '读过这条建议' }), null)
    await panel.press({ text: '读过这条回复' })
    assert.ok(panel.find({ text: '未读消息 (0)' }))
    assert.equal(JSON.stringify(snap), original)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  } finally {
    await panel.unmount()
  }
})

test('AI selection spans pages, excludes hidden results and displays a complete long preview', async () => {
  const snap = makeSnapshot()
  const first = snap.threads[0]
  snap.threads = Array.from({ length: 12 }, (_, index) => ({
    ...first, id: 'thr_pick_' + index, body: 'Review ' + index, replies: []
  }))
  snap.counts = { total: 12, open: 12, resolved: 0, replies: 0 }
  const selections: string[][] = []
  const prompt = '段落'.repeat(5998) + '结束'
  const host = mockHost({
    requests: {
      'notes.getSnapshot': () => snap,
      'notes.previewAI': input => {
        selections.push(input.threadIds)
        return {
          token: 'manual', agent: input.agent, canLaunch: false, prompt,
          records: input.threadIds.map(threadId => ({ threadId, version: 'version' }))
        }
      }
    }
  })
  const panel = await mount(panelModule, { host, locale: 'zh-CN' })
  try {
    await panel.press({ text: 'AI 协作' })
    const checkbox = (index: number) => ({ label: new RegExp('^thr_pick_' + index + ' ') })
    for (let i = 0; i < 6; i++) await panel.toggle(checkbox(i))
    await panel.press(panel.findAll({ text: '下一页' })[0])
    await panel.toggle(checkbox(6))
    await panel.toggle(checkbox(7))
    assert.equal(panel.find(checkbox(8))?.disabled, true)
    await panel.type({ label: '搜索批注、摘录、回复或作者…' }, 'Review 10')
    assert.equal(panel.find({ text: '生成任务预览' })?.disabled, true)
    await panel.toggle(checkbox(10))
    await panel.press({ text: '重置筛选' })
    await panel.press({ text: '生成任务预览' })
    assert.deepEqual(selections, [['thr_pick_10']])
    assert.equal(panel.valueOf({ label: '完整任务（可选中复制）' }), prompt)
    const response = { items: [{ kind: 'reply', threadId: 'thr_pick_10', version: 'version', body: '你好'.repeat(2000) }] }
    await panel.type({ label: '粘贴助手返回的 JSON' }, JSON.stringify(response))
    await panel.press({ text: '核对返回结果' })
    assert.equal(panel.valueOf({ label: '待发布内容' }), '[AI 辅助] ' + response.items[0].body)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  } finally {
    await panel.unmount()
  }
})
