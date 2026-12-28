import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isValidThreadId, readThreadFromDisk, sanitizeStorageDir, serializeReviewThread, THREADS_SUBDIR } from './store'
import type { GitFileChange, ThreadGitStatus } from './types'

const execFileAsync = promisify(execFile)

export async function runGitRaw(cwd: string, args: string[], maxBuffer = 1024 * 1024): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
      cwd, timeout: 4000, maxBuffer
    })
    return stdout
  } catch {
    return null
  }
}

export async function runGit(cwd: string, args: string[]): Promise<string | null> {
  const out = await runGitRaw(cwd, args)
  return out?.trim() || null
}

export async function readGitThreadStatus(workspacePath: string, storageDir: string) {
  const threadsRel = sanitizeStorageDir(storageDir) + '/' + THREADS_SUBDIR
  const raw = await runGitRaw(workspacePath, [
    'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored', '--', threadsRel
  ])
  if (raw === null) return null
  const byId: Record<string, ThreadGitStatus> = Object.create(null)
  const changes: GitFileChange[] = []
  for (const line of raw.split('\0')) {
    const code = line.slice(0, 2)
    const file = line.slice(3)
    // Porcelain paths include the repo prefix even for a nested workspace.
    const slash = file.lastIndexOf('/')
    const parent = file.slice(0, slash)
    if (!file.endsWith('.json') || (parent !== threadsRel && !parent.endsWith('/' + threadsRel))) continue
    const id = file.slice(slash + 1, -5)
    if (!isValidThreadId(id)) continue
    const status = code === '!!' ? 'ignored' : code === '??' ? 'untracked' :
      code.includes('U') || code === 'AA' || code === 'DD' ? 'unmerged' :
      code.includes('D') ? 'deleted' : code[1] === ' ' ? 'staged' : 'modified'
    const tracked = status !== 'ignored' && status !== 'untracked' && status !== 'unmerged'
    changes.push({
      id, code, path: threadsRel + '/' + id + '.json', status,
      staged: tracked && code[0] !== ' ', unstaged: tracked && code[1] !== ' '
    })
    if (byId[id] !== 'deleted') byId[id] = status
  }
  return { byId, changes }
}

export async function gitDiff(root: string, dir: string, id: string, staged: boolean) {
  if (!isValidThreadId(id)) throw new Error('Invalid review ID')
  const status = await readGitThreadStatus(root, dir)
  const file = status?.changes.find(item => item.id === id && (staged ? item.staged :
    item.unstaged || ['ignored', 'untracked', 'unmerged'].includes(item.status)))
  if (!file) throw new Error('Git status changed. Refresh before viewing the diff.')
  let text: string | null
  if (file.status === 'untracked' || file.status === 'ignored') {
    const thread = await readThreadFromDisk(root, id, dir)
    if (!thread) throw new Error('Review file unavailable')
    text = serializeReviewThread(thread).split('\n').map(line => '+' + line).join('\n')
  } else {
    text = await runGitRaw(root, [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative',
      ...(staged ? ['--cached'] : []), '--', file.path
    ], 8 * 1024 * 1024)
  }
  if (!text) throw new Error('Diff unavailable. Refresh the status or inspect this file in Git.')
  return { text: text.slice(0, 96000), truncated: text.length > 96000 }
}
