import { realpath } from 'node:fs/promises'
import { documentFromText, loadDocument, MAX_MD_BYTES, validMarkdown } from './document'
import { runGit, runGitRaw } from './git'
import type { ChangedDocument, Comparison, DiffRange, Revision } from './protocol'
import { parseReviewThread, readAllThreadsFromDisk, THREADS_SUBDIR } from './store'
import type { ReviewThread } from './types'

const MAX_DIFF = 8 * 1024 * 1024
const PREVIEW_LENGTH = 96000
const VISIBLE_RANGES = 120
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', '--find-renames']
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export async function resolveCommit(root: string, ref: string) {
  if (typeof ref !== 'string' || ref.length > 200 || !/^[\p{L}\p{N}_][\p{L}\p{N}._/~^-]*$/u.test(ref) ||
      ref.includes('..')) throw new Error('Choose a single commit, branch or tag.')
  const hash = await runGit(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
  if (!hash || !HASH.test(hash)) throw new Error('Commit unavailable. Select another base or fetch the missing history in Git.')
  return hash
}

export async function recentRevisions(root: string): Promise<Revision[]> {
  const log = await runGitRaw(root, ['log', '--no-show-signature', '-n', '20', '--format=%H%x00%s', 'HEAD', '--'])
  if (!log) throw new Error('No commit history available in this workspace.')
  return log.split('\n').flatMap(line => {
    const [hash, subject] = line.split('\0')
    return HASH.test(hash) ? [{ hash, subject: (subject ?? '').slice(0, 120) }] : []
  })
}

export function parseRanges(text: string): DiffRange[] {
  return Array.from(text.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), match => ({
    oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1),
    start: Number(match[3]), count: Number(match[4] ?? 1)
  }))
}

type Change = Pick<ChangedDocument, 'path' | 'previousPath' | 'status'>

async function changesSince(root: string, dir: string, base: string) {
  const [names, untracked] = await Promise.all([
    runGitRaw(root, [...DIFF, '--name-status', '-z', base, '--', '.'], MAX_DIFF),
    runGitRaw(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], MAX_DIFF)
  ])
  if (names === null || untracked === null) throw new Error('Unable to read all changed paths.')
  const files = new Map<string, Change>()
  const reviews = new Set<string>()
  const tokens = names.split('\0')
  for (let i = 0; i < tokens.length && tokens[i];) {
    const code = tokens[i++][0]
    const from = tokens[i++]
    const path = code === 'R' || code === 'C' ? tokens[i++] : from
    if (!path) throw new Error('Invalid Git change list.')
    if (path.startsWith(dir + '/' + THREADS_SUBDIR + '/')) reviews.add(path)
    if (!validMarkdown(path, dir)) {
      if (code === 'R' && validMarkdown(from, dir)) files.set(from, { path: from, status: 'D' })
      continue
    }
    if (code === 'R' && validMarkdown(from, dir)) files.set(path, { path, previousPath: from, status: 'R' })
    else files.set(path, { path, status: code === 'A' || code === 'C' || code === 'R' ? 'A' :
      code === 'D' ? 'D' : code === 'U' ? 'U' : 'M' })
  }
  for (const path of untracked.split('\0')) {
    if (validMarkdown(path, dir)) files.set(path, { path, status: '?' })
  }
  return { files, reviews }
}

async function patchFor(root: string, base: string, change: Change): Promise<string | null> {
  const { path, previousPath, status } = change
  if (status === '?') {
    const doc = await loadDocument(root, path)
    if (!doc.ok) return null
    // Count the full document, but only materialize the part that can be previewed.
    let count = doc.text && !doc.text.endsWith('\n') ? 1 : 0
    for (let i = 0; i < doc.text.length; i++) if (doc.text.charCodeAt(i) === 10) count++
    const sample = doc.text.slice(0, PREVIEW_LENGTH + 1).replace(/\n$/, '')
    const name = /[\r\n]/.test(path) ? JSON.stringify(path) : path
    return '+++ ' + name + '\n@@ -0,0 +1,' + count + ' @@\n' + (count ? '+' + sample.replace(/\n/g, '\n+') : '')
  }
  return runGitRaw(root, [...DIFF, '--unified=0', '--inter-hunk-context=0', base, '--', ...(previousPath ? [previousPath] : []), path], MAX_DIFF)
}

export async function documentDiff(rootPath: string, dir: string, ref: string, filePath: string) {
  const root = await realpath(rootPath)
  const base = await resolveCommit(root, ref)
  const { files } = await changesSince(root, dir, base)
  const change = files.get(filePath)
  if (!change) throw new Error('Document changes no longer match. Compare again.')
  const patch = await patchFor(root, base, change)
  if (patch === null) throw new Error('Cannot read this document diff.')
  return { text: patch.slice(0, PREVIEW_LENGTH), truncated: patch.length > PREVIEW_LENGTH }
}

function intersects(start: number, count: number, lines: { startLine: number; endLine: number }) {
  return count > 0 && lines.endLine >= start && lines.startLine < start + count
}

// Bound Git subprocesses on large reviews. Preserve the original order.
async function mapLimited<T, R>(inputs: T[], processItem: (item: T) => Promise<R>) {
  const result = new Array<R>(inputs.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(4, inputs.length) }, async () => {
    while (cursor < inputs.length) {
      const index = cursor++
      result[index] = await processItem(inputs[index])
    }
  }))
  return result
}

async function compareFile(root: string, base: string, change: Change, threads: ReviewThread[]): Promise<ChangedDocument> {
  const patch = await patchFor(root, base, change)
  const ranges = patch ? parseRanges(patch) : []
  const needOld = threads.length > 0 && change.status !== 'D' && ranges.some(r => r.oldCount > 0)
  const old = needOld
    ? await runGitRaw(root, ['cat-file', 'blob', base + ':./' + (change.previousPath ?? change.path)], MAX_MD_BYTES)
    : null
  const before = old === null ? null : documentFromText(old).locate
  const unavailable = patch === null || (!ranges.length && patch.includes('Binary files'))
  const affectedIds = threads.filter(thread => {
    if (change.status === 'A' || change.status === '?' || change.status === 'D') return true
    const current = thread.currentLocation ?? thread.anchor
    const prior = before?.(thread.anchor)
    return ranges.some(r =>
      (thread.currentLocation?.confidence !== 'orphaned' && intersects(r.start, r.count, current)) ||
      (prior?.matched && intersects(r.oldStart, r.oldCount, prior)) ||
      (!before && intersects(r.oldStart, r.oldCount, thread.anchor)))
  }).map(thread => thread.id)
  return {
    ...change, threadIds: threads.map(thread => thread.id), affectedIds, ranges: ranges.slice(0, VISIBLE_RANGES),
    ...(ranges.length > VISIBLE_RANGES ? { rangeCount: ranges.length } : {}),
    ...(needOld && !before ? { missingBaseText: true } : {}),
    ...(unavailable ? { unavailable: true } : {})
  }
}

export async function compareRevisions(rootPath: string, dir: string, ref: string): Promise<Comparison> {
  const root = await realpath(rootPath)
  const [base, head] = await Promise.all([resolveCommit(root, ref), resolveCommit(root, 'HEAD')])
  const { files, reviews } = await changesSince(root, dir, base)
  const issues: import('./types').ThreadReadIssue[] = []
  const threads = await readAllThreadsFromDisk(root, dir, issues)
  const warnings = issues.map(item => item.path)
  const byPath = new Map<string, ReviewThread[]>()
  for (const thread of threads) {
    const list = byPath.get(thread.filePath) ?? []
    list.push(thread)
    byPath.set(thread.filePath, list)
  }
  const changes = await mapLimited([...files.values()].sort((a, b) => a.path.localeCompare(b.path)), change =>
    compareFile(root, base, change, [
      ...(byPath.get(change.path) ?? []), ...(byPath.get(change.previousPath ?? '') ?? [])
    ]))
  const reopened = await mapLimited(threads.filter(thread => thread.status === 'open'), async thread => {
    const file = dir + '/' + THREADS_SUBDIR + '/' + thread.id + '.json'
    if (!reviews.has(file)) return null
    const previous = await runGitRaw(root, ['cat-file', 'blob', base + ':./' + file], MAX_DIFF)
    if (previous === null) return null
    let prior: ReviewThread | null
    try { prior = parseReviewThread(JSON.parse(previous)) } catch { prior = null }
    if (!prior || prior.id !== thread.id) {
      warnings.push(file)
      return null
    }
    const history = new Set(prior.statusHistory.map(event => event.id))
    return prior.status === 'resolved' || thread.statusHistory.some(event =>
      event.action === 'reopened' && !history.has(event.id)) ? thread.id : null
  })
  if (await resolveCommit(root, 'HEAD') !== head) throw new Error('HEAD changed. Compare again.')
  return {
    base, head, files: changes, reopenedIds: reopened.filter((id): id is string => !!id),
    warnings: [...warnings, ...changes.filter(change => change.unavailable || change.missingBaseText).map(change => change.path)].sort()
  }
}
