import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panelModule from '../src/panel'
import { addReplyToThread, createThreadRecord, getThreadFilePath, mutateThreadOnDisk, readThreadFromDisk, writeThreadToDisk } from '../src/store'
import * as workerModule from '../src/worker'

// Exercise the actual panel/worker boundary. Only Orca's workspace, storage
// and dialogs are mocked. Git and all review-file operations use a temp repo.
test('end-to-end review workflow retains legacy data through migration, drafts, triage, comparison, AI and suggestion decisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-review-workflow-'))
  const storageDir = '.orca-reviews'
  const original = '# Document\n\nThe target paragraph.\n'
  const changed = '# Document\n\nAdded above.\nThe target paragraph.\n'
  const peer = { name: 'Peer', email: 'peer@example.org' }
  const target = { workspaceId: 'demo', branch: 'main', displayName: 'Demo', terminals: [] }
  const git = async (...args: string[]) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=' + join(root, 'no-hooks'), '-c', 'user.name=Local',
    '-c', 'user.email=local@example.org', '-c', 'commit.gpgsign=false', ...args
  ], { cwd: root })).stdout.trim()
  try {
    await git('init', '-q', '-b', 'main')
    await writeFile(join(root, 'before.md'), original, 'utf8')
    const initial = await writeThreadToDisk(root, createThreadRecord({
      filePath: 'before.md', body: 'Please review.', author: peer,
      anchor: { exact: 'The target paragraph.', startLine: 3, endLine: 3 }
    }))
    const json = getThreadFilePath(root, initial.id)
    await git('add', '.')
    await git('commit', '-qm', 'Base review')
    await git('mv', 'before.md', 'after.md')
    await writeFile(join(root, 'after.md'), changed, 'utf8')
    const index = await git('ls-files', '--stage')
    const before = await readFile(json, 'utf8')
    const workerHost = mockHost({
      capabilities: ['storage:own', 'workspace:write', 'workspace:read', 'settings:own'],
      settings: { language: 'zh-CN', authorName: 'Local', authorEmail: 'local@example.org' },
      results: {
        'workspace.readContext': target,
        'workspace.list': { workspaces: [
          { id: 'demo', kind: 'worktree', name: 'Demo', path: root, branch: 'main', hostId: 'local' }
        ], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(workerModule, { host: workerHost, events: ['workspace.changed'], commands: ['gitReviewNotes.refresh'] })
    try {
      const caller = { panel: 'review-notes-panel' }
      const host = mockHost({
        capabilities: ['storage:own', 'workspace:write', 'workspace:read', 'settings:own'],
        results: { 'files.saveAs': { status: 'saved' } },
        requests: {
          'notes.getSnapshot': input => worker.request('notes.getSnapshot', input, caller),
          'notes.previewMigration': input => worker.request('notes.previewMigration', input, caller),
          'notes.migrateFilePath': input => worker.request('notes.migrateFilePath', input, caller),
          'notes.previewLocation': input => worker.request('notes.previewLocation', input, caller),
          'notes.reanchor': input => worker.request('notes.reanchor', input, caller),
          'notes.setTriage': input => worker.request('notes.setTriage', input, caller),
          'notes.addReply': input => worker.request('notes.addReply', input, caller),
          'notes.compare': input => worker.request('notes.compare', input, caller),
          'notes.previewAI': input => worker.request('notes.previewAI', input, caller),
          'notes.applyAI': input => worker.request('notes.applyAI', input, caller),
          'notes.decideSuggestion': input => worker.request('notes.decideSuggestion', input, caller),
          'notes.gitDiff': input => worker.request('notes.gitDiff', input, caller)
        }
      })
      const panel = await mount(panelModule, { host, locale: 'zh-CN' })
      try {
        await panel.select({ label: '选择新文档路径' }, 'after.md')
        await panel.press({ text: '迁移批注' })
        assert.equal(await readFile(json, 'utf8'), before)
        await panel.press({ text: '确认迁移' })
        await panel.press({ text: '核对原文' })
        await panel.press({ text: /^选中此处/ })
        await panel.press({ text: '确认重新关联' })
        await panel.press({ text: '负责人和分类' })
        await panel.select({ label: '负责人' }, 'email:local@example.org')
        await panel.select({ label: '批注分类' }, 'blocker')
        await panel.press({ text: '保存负责人和分类' })
        assert.ok(panel.find({ text: '我的待办 (1)' }))
        const checkpoint = await readFile(json, 'utf8')
        await panel.press({ text: '回复' })
        await panel.type({ label: '回复 Peer' }, 'My local draft')
        await panel.press({ text: '存为本机草稿' })
        assert.equal(await readFile(json, 'utf8'), checkpoint)
        await panel.press({ text: '继续撰写' })
        await panel.press({ text: '发送回复' })
        await mutateThreadOnDisk(root, initial.id, storageDir, current =>
          addReplyToThread(current, { body: 'Another reply', author: peer }).thread)
        await panel.post('notes.changed', { reason: 'external' })
        const pulled = await readFile(json, 'utf8')
        await panel.press({ text: '未读消息 (1)' })
        await panel.press({ text: '将当前结果标为已读' })
        assert.equal(await readFile(json, 'utf8'), pulled)
        await panel.press({ text: '重置筛选' })
        await panel.press({ text: '增量复审' })
        await panel.type({ label: '基准提交、分支或标签' }, 'HEAD', { replace: true })
        await panel.press({ text: '比较变动' })
        await panel.select({ label: '复审范围' }, 'changedFiles')
        assert.ok(panel.find({ text: initial.body }))
        await panel.press({ text: '收起复审' })
        await panel.press({ text: 'AI 协作' })
        await panel.toggle({ label: new RegExp('^' + initial.id) })
        await panel.select({ label: '协作任务' }, 'rewrite')
        await panel.toggle({ label: '包含原文引用' })
        await panel.press({ text: '生成任务预览' })
        const prompt = String(panel.valueOf({ label: '完整任务（可选中复制）' }))
        const record = JSON.parse(prompt.slice(prompt.indexOf('{\n  "discussions"'))).discussions[0]
        assert.equal(record.original, initial.anchor.exact)
        assert.ok(!prompt.includes('My local draft') && !prompt.includes(peer.email!))
        await panel.type({ label: '粘贴助手返回的 JSON' }, JSON.stringify({ items: [{
          threadId: initial.id, version: record.version, kind: 'suggestion', original: record.original,
          replacement: 'A clearer paragraph.', reason: 'Improve clarity'
        }] }))
        await panel.press({ text: '核对返回结果' })
        assert.equal(await readFile(json, 'utf8'), pulled)
        await panel.press({ text: '确认保存此建议' })
        await panel.press({ text: '收起 AI 协作' })
        await panel.press({ text: '修改建议 (1)' })
        await panel.press({ text: '采纳' })
        await panel.press({ text: '确认决定' })
        const current = (await readThreadFromDisk(root, initial.id))!
        assert.equal(current.schemaVersion, 2)
        assert.equal(current.filePath, 'after.md')
        assert.equal(current.anchor.startLine, 4)
        assert.equal(current.review?.anchorHistory?.length, 2)
        assert.equal(current.review?.triage?.at(-1)?.assignee?.email, 'local@example.org')
        assert.equal(current.review?.suggestions?.[0].status, 'accepted')
        assert.equal(current.review?.suggestions?.[0].origin, 'ai')
        assert.equal(current.replies.length, 2)
        assert.equal(current.status, 'open')
        await panel.press({ text: '分享预览' })
        await panel.toggle({ label: '隐藏作者和负责人' })
        await panel.press({ text: '保存预览内容' })
        const exported = (host.callsOf('files.saveAs')[0] as { data: string }).data
        assert.ok(exported.includes('已采纳') && exported.includes('A clearer paragraph.'))
        assert.ok(exported.includes('AI 辅助'))
        assert.ok(!exported.includes('Peer') && !exported.includes('local@example.org'))
        await panel.select({ label: 'Git 协作批注' }, 'git')
        await panel.press({ text: '查看差异' })
        assert.ok(String(panel.valueOf({ label: 'Git 差异（可选中复制）' })).includes('suggestions'))
        assert.equal(await readFile(join(root, 'after.md'), 'utf8'), changed)
        assert.equal(await git('ls-files', '--stage'), index)
        assert.deepEqual(workerHost.callsOf('agent.launch'), [])
        assert.deepEqual(panel.errors, [])
        assert.deepEqual(panel.warnings, [])
        assert.deepEqual(panel.refusals, [])
        assert.deepEqual(worker.refusals, [])
      } finally {
        await panel.unmount()
      }
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
