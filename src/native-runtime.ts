import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

// Orca 1.4.324's local worktree protocol. No general RPC or profile information
// is exposed to a plugin frame. Opt-in is checked in the worker before connecting.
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
  updatedAt?: number
  sentAt?: number
  side: 'modified'
}

export interface NativeWorkspace {
  id: string
  notes: NativeNote[]
  apply(add: NativeNote[], remove: NativeNote[]): Promise<NativeNote[]>
}

function unavailable(): Error {
  return new Error('Native Markdown notes are unavailable on this host.')
}

async function localConnection() {
  const uid = process.getuid?.()
  if (uid === undefined || !['darwin', 'linux'].includes(process.platform)) throw unavailable()
  const profile = process.env.ORCA_USER_DATA_PATH || (process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'orca')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca'))
  if (resolve(profile) !== profile) throw unavailable()
  const metadataPath = join(profile, 'orca-runtime.json')
  const [directory, file] = await Promise.all([lstat(profile), lstat(metadataPath)])
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) ||
      !file.isFile() || file.uid !== uid || (file.mode & 0o077) || file.size > 65536) throw unavailable()
  const data = JSON.parse(await readFile(metadataPath, 'utf8'))
  if (!Array.isArray(data?.transports) || !data.runtimeId || typeof data.authToken !== 'string' ||
      !data.authToken || typeof data.runtimeId !== 'string') throw unavailable()
  const path = data.transports.find((item: { kind?: string }) => item?.kind === 'unix')?.endpoint
  if (typeof path !== 'string' || resolve(path) !== path || !/^o-[\w-]+\.sock$/.test(basename(path))) {
    throw unavailable()
  }
  if (dirname(path) !== profile) {
    // Orca shortens overlong socket paths into two private, user-owned directories.
    const parent = '/tmp/.orca-daemon-' + uid
    const hash = createHash('sha256').update(profile).digest('hex').slice(0, 12)
    if (dirname(path) !== join(parent, hash)) throw unavailable()
    for (const p of [parent, dirname(path)]) {
      const stat = await lstat(p)
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) throw unavailable()
    }
  }
  const socket = await lstat(path)
  if (!socket.isSocket() || socket.uid !== uid) throw unavailable()
  return { path, runtimeId: data.runtimeId as string, authToken: data.authToken as string }
}

type Connection = Awaited<ReturnType<typeof localConnection>>
type NoteWrite = {
  diffCommentsBase: NativeNote[]
  diffComments: NativeNote[]
  deliveredDiffCommentSnapshots: Partial<NativeNote>[]
}

function callWorktree(
  connection: Connection, worktree: string, write?: NoteWrite
): Promise<{ id: string; path: string; hostId: string; diffComments?: NativeNote[] }> {
  const id = randomBytes(16).toString('hex')
  const request = JSON.stringify({
    id, authToken: connection.authToken,
    method: write ? 'worktree.set' : 'worktree.show',
    params: { worktree, ...write }
  })
  if (request.length > 2_000_000) throw unavailable()
  return new Promise((resolveResult, reject) => {
    const socket = createConnection(connection.path)
    const timer = setTimeout(fail, 6000)
    let buffer = ''
    let settled = false
    function finish() {
      settled = true
      clearTimeout(timer)
      socket.destroy()
    }
    function fail() {
      if (settled) return
      finish()
      reject(unavailable())
    }
    socket.setEncoding('utf8')
    socket.once('error', fail)
    socket.once('close', fail)
    socket.once('connect', () => socket.write(request + '\n'))
    socket.on('data', (chunk) => {
      if (settled) return
      buffer += chunk
      if (buffer.length > 6_000_000) return fail()
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        try {
          const frame = JSON.parse(line)
          if (frame?._keepalive === true) continue
          if (frame?.id !== id || !frame.ok || frame._meta?.runtimeId !== connection.runtimeId ||
              !frame.result?.worktree) return fail()
          finish()
          resolveResult(frame.result.worktree)
          return
        } catch {
          return fail()
        }
      }
    })
  })
}

function checkedNotes(row: Awaited<ReturnType<typeof callWorktree>>, root: string): NativeNote[] {
  if (row?.hostId !== 'local' || row.path !== root || typeof row.id !== 'string' ||
      !row.id.endsWith('::' + root)) throw unavailable()
  const notes = row.diffComments ?? []
  if (!Array.isArray(notes) || new Set(notes.map(n => n?.id)).size !== notes.length ||
      notes.some(n => !n || typeof n.id !== 'string' || typeof n.body !== 'string' ||
        typeof n.filePath !== 'string' || typeof n.worktreeId !== 'string' ||
        !Number.isInteger(n.lineNumber) || !Number.isFinite(n.createdAt) || n.side !== 'modified')) {
    throw unavailable()
  }
  return notes
}

// Orca merges edits against diffCommentsBase. An edited card retains its original
// ID, so restoring the same projection is an update, never a delete plus add.
export function planNoteWrite(id: string, notes: NativeNote[], add: NativeNote[], remove: NativeNote[]): NoteWrite {
  const existing = new Set(notes.map(n => n.id))
  const removing = new Set(remove.map(n => n.id))
  const desired = new Map(add.map(n => [n.id, n]))
  if (existing.size !== notes.length || desired.size !== add.length || removing.size !== remove.length ||
      add.some(n => n.worktreeId !== id || n.source !== 'markdown' ||
        (existing.has(n.id) && (!removing.has(n.id) || !n.id.startsWith('grn:')))) ||
      remove.some(n => !notes.includes(n) || n.source !== 'markdown' || n.worktreeId !== id)) {
    throw unavailable()
  }
  const next = notes.map(n => {
    const replacement = desired.get(n.id)
    return replacement
      ? { ...replacement, ...(n.sentAt !== undefined ? { sentAt: n.sentAt } : {}),
          updatedAt: Math.max(Date.now(), (n.updatedAt ?? 0) + 1) }
      : n
  })
  return {
    diffCommentsBase: notes,
    diffComments: next.concat(add.filter(n => !existing.has(n.id))),
    deliveredDiffCommentSnapshots: remove.filter(n => !desired.has(n.id)).map(
      ({ id, body, filePath, lineNumber, startLine, selectedText, source, updatedAt }) =>
        ({ id, body, filePath, lineNumber, startLine, selectedText, source, updatedAt })
    )
  }
}

export async function openNativeWorkspace(workspacePath: string): Promise<NativeWorkspace> {
  const root = await realpath(workspacePath)
  const connection = await localConnection()
  const original = await callWorktree(connection, 'path:' + root)
  const notes = checkedNotes(original, root)
  const id = original.id
  return {
    id, notes,
    async apply(add, remove) {
      if (!add.length && !remove.length) return notes
      const write = planNoteWrite(id, notes, add, remove)
      const updated = await callWorktree(connection, 'id:' + id, write)
      if (updated.id !== id) throw unavailable()
      const result = checkedNotes(updated, root)
      const byId = new Map(result.map(n => [n.id, n]))
      for (const n of add) {
        const saved = byId.get(n.id)
        if (!saved || saved.body !== n.body || saved.filePath !== n.filePath ||
            saved.lineNumber !== n.lineNumber || saved.startLine !== n.startLine ||
            saved.selectedText !== n.selectedText || saved.worktreeId !== id || saved.source !== 'markdown') {
          throw unavailable()
        }
      }
      if (write.deliveredDiffCommentSnapshots.some(n => n.id && byId.has(n.id))) throw unavailable()
      return result
    }
  }
}
