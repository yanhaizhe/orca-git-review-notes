import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseAIResults } from '../src/ai-model'
import type { AIRequest, AIResult } from '../src/protocol'
import { readAllThreadsFromDisk } from '../src/store'
import * as workerModule from '../src/worker'

const scope = { workspaceId: 'review-ai', branch: 'main', storageDir: '.orca-reviews' }
const caller = { panel: 'review-notes-panel' }
const author = 'reviewer@example.org'
const markdown = 'Private heading\n\nOriginal **phrase** here.\n\nNot for the prompt.'
const request = {
  intent: 'review', agent: 'codex', includeReplies: false, includeQuotes: false, includePaths: false
} as const

async function fixture(
  enabled: boolean,
  run: (root: string, host: ReturnType<typeof mockHost>, worker: Awaited<ReturnType<typeof mountWorker>>, ids: string[]) => Promise<void>
) {
  const root = await mkdtemp(join(tmpdir(), 'grn-ai-test-'))
  try {
    await writeFile(join(root, 'spec.md'), markdown, 'utf8')
    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'settings:own', 'storage:own', 'agent:launch'],
      settings: { language: 'en', authorName: 'Private author', authorEmail: author, allowAgentLaunch: enabled },
      storage: { 'review.draft.v1.private': 'Confidential draft' },
      results: {
        'workspace.readContext': { workspaceId: scope.workspaceId, branch: 'main', displayName: 'work', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: scope.workspaceId, path: root, name: 'work', kind: 'worktree', hostId: 'local', branch: 'main' }],
          truncated: false
        },
        'statusBar.update': { ok: true },
        // This is a test host response. The actual Orca launcher is never invoked.
        'agent.launch': { terminalId: 'mock-terminal' }
      }
    })
    const worker = await mountWorker(workerModule, {
      host, events: ['workspace.changed'], commands: ['gitReviewNotes.refresh']
    })
    try {
      const ids = []
      for (const body of ['Check wording', 'Second issue', 'Never include this thread']) {
        const result = await worker.request('notes.createThread', {
          ...scope, filePath: 'spec.md', body, anchor: { exact: 'Original phrase here.', startLine: 3, endLine: 3 }
        })
        ids.push(result.thread.id)
      }
      await worker.request('notes.addReply', { ...scope, threadId: ids[0], body: 'Unshared reply' })
      await run(root, host, worker, ids)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('default AI preview limits data, refuses a launch when disabled and imports only confirmed reviewed output', () =>
  fixture(false, async (root, host, worker, ids) => {
    const input = { ...scope, ...request, threadIds: [ids[0]] }
    await assert.rejects(worker.request('notes.previewAI', input, { panel: 'other' }))
    const preview = await worker.request('notes.previewAI', input, caller)
    assert.equal(preview.canLaunch, false)
    assert.ok(preview.prompt.includes('Check wording') && preview.prompt.includes(ids[0]))
    for (const secret of ['Private heading', 'Original **phrase** here.', 'Not for the prompt.', 'Private author',
      'Unshared reply', 'Never include this thread', 'Confidential draft', 'spec.md', root, author, ids[1]]) {
      assert.ok(!preview.prompt.includes(secret), secret)
    }
    const approval = { ...scope, token: preview.token, confirmed: true as const }
    await assert.rejects(worker.request('notes.launchAI', approval, caller))
    const record = preview.records[0]
    const result: AIResult = { ...record, kind: 'reply', body: 'Clarify this phrase.' }
    const inputResult = { ...approval, result }
    await assert.rejects(worker.request('notes.applyAI', { ...inputResult, confirmed: false as true }, caller))
    await assert.rejects(worker.request('notes.applyAI', {
      ...inputResult, result: { ...result, threadId: ids[1] }
    }, caller))
    const posted = await worker.request('notes.applyAI', inputResult, caller)
    assert.equal(posted.thread.replies.at(-1)?.body, '[AI assisted] Clarify this phrase.')
    assert.equal(posted.thread.status, 'open')
    await assert.rejects(worker.request('notes.applyAI', inputResult, caller))
    assert.equal((await readAllThreadsFromDisk(root)).find(th => th.id === ids[0])?.replies.length, 2)
    assert.equal(await readFile(join(root, 'spec.md'), 'utf8'), markdown)
    assert.deepEqual(host.callsOf('agent.launch'), [])
  }))

test('only a single explicit launch of an unchanged prompt reaches the mocked Orca launcher', () =>
  fixture(true, async (_root, host, worker, ids) => {
    const input = { ...scope, ...request, threadIds: [ids[0]], includeReplies: true, includeQuotes: true }
    const preview = await worker.request('notes.previewAI', input, caller)
    assert.equal(preview.canLaunch, true)
    assert.ok(preview.prompt.includes('Unshared reply'))
    assert.ok(preview.prompt.includes('Original **phrase** here.'))
    assert.ok(!preview.prompt.includes('Private heading'))
    const approval = { ...scope, token: preview.token, confirmed: true as const }
    await assert.rejects(worker.request('notes.launchAI', { ...approval, token: 'unknown' }, caller))
    await assert.rejects(worker.request('notes.launchAI', { ...approval, branch: 'other' }, caller))
    await assert.rejects(worker.request('notes.launchAI', { ...approval, confirmed: false as true }, caller))
    assert.deepEqual(host.callsOf('agent.launch'), [])
    const result = await worker.request('notes.launchAI', approval, caller)
    assert.equal(result.terminalId, 'mock-terminal')
    await assert.rejects(worker.request('notes.launchAI', approval, caller))
    assert.deepEqual(host.callsOf('agent.launch'), [{ workspaceId: scope.workspaceId, agent: 'codex', prompt: preview.prompt }])
    assert.deepEqual(host.callsOf('terminal.sendText'), [])
    assert.deepEqual(host.refusals, [])
  }))

test('stale prompts, stale suggestions, unsupported agents and malformed scopes fail closed', () =>
  fixture(true, async (root, host, worker, ids) => {
    const input = { ...scope, ...request, includeQuotes: true, threadIds: [ids[0]] }
    await assert.rejects(worker.request('notes.previewAI', { ...input, agent: 'not-an-agent' as AIRequest['agent'] }, caller))
    await assert.rejects(worker.request('notes.previewAI', { ...input, threadIds: [] }, caller))
    await assert.rejects(worker.request('notes.previewAI', { ...input, threadIds: [ids[0], ids[0]] }, caller))
    await assert.rejects(worker.request('notes.previewAI', { ...input, threadIds: ['../../spec.md'] }, caller))
    const preview = await worker.request('notes.previewAI', input, caller)
    const approval = { ...scope, token: preview.token, confirmed: true as const }
    const row = preview.records[0]
    const proposal: AIResult = {
      threadId: row.threadId, version: row.version, kind: 'suggestion', original: row.original!,
      replacement: 'Shorter.', reason: 'Concise'
    }
    await writeFile(join(root, 'spec.md'), 'different document', 'utf8')
    await assert.rejects(worker.request('notes.launchAI', approval, caller))
    await assert.rejects(worker.request('notes.applyAI', { ...approval, result: proposal }, caller))
    await assert.rejects(worker.request('notes.applyAI', {
      ...approval, result: { threadId: row.threadId, version: row.version, kind: 'reply', body: 'Stale review' }
    }, caller))
    await writeFile(join(root, 'spec.md'), markdown, 'utf8')
    const next = await worker.request('notes.previewAI', input, caller)
    await worker.request('notes.updateThread', { ...scope, threadId: ids[0], body: 'Changed meanwhile' })
    await assert.rejects(worker.request('notes.launchAI', { ...approval, token: next.token }, caller))
    await assert.rejects(worker.request('notes.applyAI', { ...approval, token: next.token, result: proposal }, caller))
    assert.deepEqual(host.callsOf('agent.launch'), [])
  }))

test('AI result preview accepts only mapped, typed items with exact originals and can create an unapplied suggestion', () =>
  fixture(false, async (root, host, worker, ids) => {
    const git = async (...args: string[]) => (await promisify(execFile)('git', [
      '-c', 'core.hooksPath=' + join(root, 'no-hooks'), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args
    ], { cwd: root })).stdout.trim()
    await git('init', '-q', '-b', 'main')
    await git('add', 'spec.md')
    await git('commit', '-qm', 'start')
    const base = await git('rev-parse', 'HEAD')
    await writeFile(join(root, 'spec.md'), markdown + '\nDelta text', 'utf8')
    const input = { ...scope, ...request, includeQuotes: true, includePaths: true, base, threadIds: ids.slice(0, 2) }
    await assert.rejects(worker.request('notes.previewAI', { ...input, base: 'a'.repeat(41) }, caller))
    const preview = await worker.request('notes.previewAI', input, caller)
    assert.ok(preview.prompt.includes('Delta text'))
    assert.ok(preview.prompt.includes('spec.md'))
    const { threadId, version, original } = preview.records[0]
    const proposal = { kind: 'suggestion', threadId, version, original, replacement: 'Better.', reason: 'Clearer' }
    const records = preview.records
    for (const invalid of [
      { items: [proposal], action: 'delete' }, { items: [proposal, proposal] },
      { items: [{ ...proposal, original: 'invalid' }] }, { items: [{ ...proposal, body: 'bad' }] },
      { items: [{ ...proposal, kind: 'command' }] }, { items: [{ ...proposal, version: 'wrong' }] },
      { items: [{ ...proposal, threadId: ids[2] }] }, { items: [] }
    ]) assert.throws(() => parseAIResults(JSON.stringify(invalid), records))
    const [result] = parseAIResults('```json\n' + JSON.stringify({ items: [proposal] }) + '\n```', records)
    const approval = { ...scope, token: preview.token, confirmed: true as const }
    const other = { kind: 'reply' as const, threadId: records[1].threadId, version: records[1].version, body: 'Seen' }
    await writeFile(join(root, 'spec.md'), markdown + '\nDifferent patch', 'utf8')
    await assert.rejects(worker.request('notes.applyAI', { ...approval, result: other }, caller))
    await writeFile(join(root, 'spec.md'), markdown + '\nDelta text', 'utf8')
    const posted = await worker.request('notes.applyAI', { ...approval, result }, caller)
    const second = await worker.request('notes.applyAI', { ...approval, result: other }, caller)
    assert.equal(second.thread.replies.at(-1)?.body, '[AI assisted] Seen')
    assert.equal(posted.thread.review?.suggestions?.[0].origin, 'ai')
    assert.equal(posted.thread.review?.suggestions?.[0].status, 'proposed')
    assert.equal(await readFile(join(root, 'spec.md'), 'utf8'), markdown + '\nDelta text')
    assert.deepEqual(host.callsOf('agent.launch'), [])
  }))

test('opening the agent terminal keeps its task usable, but a workspace or branch switch revokes it', () =>
  fixture(true, async (_root, host, worker, ids) => {
    const input = { ...scope, ...request, threadIds: [ids[0]] }
    const preview = await worker.request('notes.previewAI', input, caller)
    const approval = { ...scope, token: preview.token, confirmed: true as const }
    const terminal = await worker.request('notes.launchAI', approval, caller)
    const context = { workspaceId: scope.workspaceId, branch: 'main', displayName: 'work', terminals: [{ id: terminal.terminalId }] }
    await worker.emit('workspace.changed', { context })
    const saved = await worker.request('notes.applyAI', {
      ...approval, result: { ...preview.records[0], kind: 'reply', body: 'Confirmed review' }
    }, caller)
    assert.equal(saved.thread.replies.at(-1)?.body, '[AI assisted] Confirmed review')
    for (const changed of [{ ...context, workspaceId: 'other' }, { ...context, branch: 'other' }, null]) {
      const next = await worker.request('notes.previewAI', input, caller)
      await worker.emit('workspace.changed', { context: changed })
      await worker.emit('workspace.changed', { context })
      await assert.rejects(worker.request('notes.launchAI', { ...approval, token: next.token }, caller))
    }
    assert.equal(host.callsOf('agent.launch').length, 1)
  }))
