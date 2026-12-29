import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

export interface NativeNote {
  id: string
  worktreeId: string
  filePath: string
  source?: 'diff' | 'markdown'
  lineNumber: number
  startLine?: number
  selectedText?: string
  body: string
  createdAt: number
  sentAt?: number
  side: 'modified' | 'original'
}

export interface NativeWorkspace {
  readonly id: string
  readonly notes: readonly NativeNote[]
}

const run = promisify(execFile)

function unavailable(): Error {
  return new Error('Native Markdown notes are unavailable on this host.')
}

// Only use the host CLI or an installed Orca launcher. Do not search a repository
// or run bare "orca" on Linux, where it can be the screen reader.
async function localCli(root: string): Promise<string> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw unavailable()
  const supplied = process.env.ORCA_CLI_COMMAND
  const candidates = supplied ? [supplied] : [
    ...(process.resourcesPath ? [join(process.resourcesPath, 'bin', 'orca')] : []),
    ...(process.platform === 'darwin'
      ? ['/Applications/Orca.app/Contents/Resources/bin/orca', join(homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca')]
      : ['/usr/bin/orca-ide', '/usr/local/bin/orca-ide', join(homedir(), '.local/bin/orca-ide')])
  ]
  for (const path of candidates) {
    if (resolve(path) !== path || path.startsWith(root + '/') || !['orca', 'orca-ide'].includes(basename(path))) continue
    const file = await realpath(path).catch(() => null)
    if (file && !file.startsWith(root + '/') && file !== '/usr/bin/orca') return path
  }
  throw unavailable()
}

export function parseNativeWorkspace(stdout: string, root: string): NativeWorkspace {
  const response = JSON.parse(stdout)
  const row = response?.result?.worktree
  if (response?.ok !== true || row?.hostId !== 'local' || row.path !== root ||
      typeof row.id !== 'string' || !row.id.endsWith('::' + root)) throw unavailable()
  const notes: NativeNote[] = row.diffComments ?? []
  if (!Array.isArray(notes)) throw unavailable()
  const markdown = notes.filter(n => n?.source === 'markdown' && n.side === 'modified' && n.worktreeId === row.id)
  if (new Set(markdown.map(n => n.id)).size !== markdown.length ||
      markdown.some(n => typeof n.id !== 'string' || !n.id || typeof n.body !== 'string' ||
        typeof n.filePath !== 'string' || !Number.isSafeInteger(n.lineNumber) || n.lineNumber < 1 ||
        !Number.isSafeInteger(n.createdAt) || (n.selectedText != null && typeof n.selectedText !== 'string') ||
        (n.startLine != null && (!Number.isSafeInteger(n.startLine) || n.startLine < 1 || n.startLine > n.lineNumber)))) {
    throw unavailable()
  }
  return { id: row.id, notes: markdown }
}

// The worker supplies the active local root. No command, flags or note contents
// come from the panel. Only the public, read-only CLI is used, without a shell.
export async function openNativeWorkspace(workspacePath: string): Promise<NativeWorkspace> {
  try {
    const root = await realpath(workspacePath)
    const cli = await localCli(root)
    const { stdout } = await run(cli, [
      'worktree', 'show', '--environment', 'local', '--worktree', 'path:' + root, '--json'
    ], { cwd: dirname(cli), timeout: 6000, maxBuffer: 6_000_000 })
    return parseNativeWorkspace(stdout, root)
  } catch {
    // A CLI error can include local paths or the raw response.
    throw unavailable()
  }
}
