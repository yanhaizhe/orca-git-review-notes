import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, test } from 'orca/testing'
import { compareRevisions, documentDiff, parseRanges, recentRevisions, resolveCommit } from '../src/incremental'
import { createThreadRecord, mutateThreadOnDisk, transitionThreadStatus, writeThreadToDisk } from '../src/store'

type Git = (...args: string[]) => Promise<string>
const dir = '.review notes'
const author = { name: 'Reviewer' }
async function repo(run: (workspace: string, git: Git) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'grn-revisions-'))
  const workspace = join(root, 'nested path')
  const git: Git = async (...args) => (await promisify(execFile)('git', [
    '-c', 'core.hooksPath=' + join(root, 'no-hooks'), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args
  ], { cwd: root })).stdout.trim()
  try {
    await git('init', '-q', '-b', 'main')
    await mkdir(workspace)
    await run(workspace, git)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('incremental review covers committed, staged, unstaged and untracked files and exactly the affected passages', () =>
  repo(async (root, git) => {
    const filePath = '需求 [a].md'
    const doc = join(root, filePath)
    await writeFile(doc, 'heading\nold statement\nmore\nunchanged\n', 'utf8')
    await writeFile(join(root, 'gone.md'), 'deleted', 'utf8')
    const add = (exact: string, startLine: number) => writeThreadToDisk(root, createThreadRecord({
      author, filePath, body: 'check ' + exact, anchor: { exact, startLine, endLine: startLine }
    }), dir)
    const changed = await add('old statement', 2)
    const same = await add('unchanged', 4)
    await mutateThreadOnDisk(root, same.id, dir, t => transitionThreadStatus(t, 'resolved', author))
    await git('add', '.')
    await git('commit', '-qm', 'base')
    const base = await git('rev-parse', 'HEAD')
    await writeFile(doc, 'heading\nreplacement\nmore\nunchanged\n', 'utf8')
    await git('commit', '-qam', 'rewrite')
    await mutateThreadOnDisk(root, same.id, dir, t => transitionThreadStatus(t, 'open', author))
    await git('rm', '-q', '--', 'nested path/gone.md')
    await writeFile(join(root, 'new.markdown'), 'staged\n', 'utf8')
    await git('add', '--', 'nested path/new.markdown')
    await writeFile(doc, 'heading\nreplacement\nmore\nunchanged\nextra\n', 'utf8')
    await writeFile(join(root, 'untracked.md'), 'untracked\n', 'utf8')
    await writeFile(join(root, '..', 'outside.md'), 'outside', 'utf8')
    await writeFile(join(root, dir, 'private.md'), 'excluded', 'utf8')
    const before = await git('status', '--porcelain=v1')
    const result = await compareRevisions(root, dir, 'HEAD~1')
    assert.equal(result.base, base)
    assert.equal(result.head, await git('rev-parse', 'HEAD'))
    assert.deepEqual(result.reopenedIds, [same.id])
    assert.deepEqual(result.warnings, [])
    const file = result.files.find(item => item.path === filePath)!
    assert.deepEqual(file.ranges, [
      { oldStart: 2, oldCount: 1, start: 2, count: 1 },
      { oldStart: 4, oldCount: 0, start: 5, count: 1 }
    ])
    assert.deepEqual(file.affectedIds, [changed.id])
    assert.equal(file.threadIds.length, 2)
    assert.equal(result.files.length, 4)
    assert.equal(result.files.find(item => item.path === 'new.markdown')?.status, 'A')
    assert.equal(result.files.find(item => item.path === 'gone.md')?.status, 'D')
    assert.equal(result.files.find(item => item.path === 'untracked.md')?.status, '?')
    assert.ok((await documentDiff(root, dir, base, filePath)).text.includes('+replacement'))
    assert.ok((await documentDiff(root, dir, base, 'untracked.md')).text.includes('+untracked'))
    await assert.rejects(documentDiff(root, dir, base, '../outside.md'))
    await assert.rejects(documentDiff(root, dir, base, dir + '/private.md'))
    assert.equal((await recentRevisions(root))[1].hash, base)
    assert.equal(await git('status', '--porcelain=v1'), before)
    assert.ok((await readFile(doc, 'utf8')).endsWith('extra\n'))
  }))

test('renames retain old file discussions, removed lines remain reviewable and invalid refs are rejected', () =>
  repo(async (root, git) => {
    const filePath = 'old.md'
    const text = 'Intro\nFIRST\nSecond paragraph\nMiddle\nAnother line\nLast sentence\n'
    await writeFile(join(root, filePath), text, 'utf8')
    const thread = await writeThreadToDisk(root, createThreadRecord({
      author, filePath, body: 'removed text', anchor: { exact: 'FIRST', startLine: 2, endLine: 2 }
    }), dir)
    await git('add', '.')
    await git('commit', '-qm', 'base')
    for (const invalid of ['--help', 'HEAD:./path', 'HEAD..main', 'missing', '../docs', 'x\n', 'HEAD^999']) {
      await assert.rejects(resolveCommit(root, invalid))
    }
    await git('mv', 'nested path/old.md', 'nested path/new.md')
    await writeFile(join(root, 'new.md'), text.replace('FIRST\n', ''), 'utf8')
    const result = await compareRevisions(root, dir, 'HEAD')
    assert.equal(result.files.length, 1)
    assert.equal(result.files[0].status, 'R')
    assert.equal(result.files[0].previousPath, filePath)
    assert.deepEqual(result.files[0].affectedIds, [thread.id])
    assert.deepEqual(result.files[0].ranges, [{ oldStart: 2, oldCount: 1, start: 1, count: 0 }])
    const diff = await documentDiff(root, dir, 'HEAD', 'new.md')
    assert.ok(diff.text.includes('-FIRST'))
    assert.deepEqual(parseRanges(diff.text), result.files[0].ranges)
  }))

test('large change lists keep all affected discussions while bounding preview data', () =>
  repo(async (root, git) => {
    const filePath = 'many.md'
    const body = (version: string) => Array.from({ length: 150 }, (_, n) =>
      version + ' ' + n + '\nUnchanged line ' + n + '\n').join('')
    await writeFile(join(root, filePath), body('old'), 'utf8')
    const last = await writeThreadToDisk(root, createThreadRecord({
      author, filePath, body: 'last affected line', anchor: { exact: 'old 149', startLine: 299, endLine: 299 }
    }), dir)
    await git('add', '.')
    await git('commit', '-qm', 'base')
    await writeFile(join(root, filePath), body('new'), 'utf8')
    const large = 'lots of lines.md'
    await writeFile(join(root, large), '\n'.repeat(250000) + 'final', 'utf8')
    const result = await compareRevisions(root, dir, 'HEAD')
    const many = result.files.find(file => file.path === filePath)!
    assert.equal(many.rangeCount, 150)
    assert.equal(many.ranges.length, 120)
    assert.deepEqual(many.affectedIds, [last.id])
    assert.deepEqual(result.warnings, [])
    assert.equal(result.files.find(file => file.path === large)?.ranges[0].count, 250001)
    const preview = await documentDiff(root, dir, 'HEAD', large)
    assert.ok(preview.truncated)
    assert.equal(preview.text.length, 96000)
    assert.ok(preview.text.includes('@@ -0,0 +1,250001 @@\n+\n+'))
  }))
