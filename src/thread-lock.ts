import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function hasCode(err: unknown, code: string): boolean {
  return (err as { code?: string })?.code === code
}

// Only remove a dead owner's unique marker. Never recursively remove a lock
// directory: another process may have acquired it while we were inspecting it.
async function recoverAbandonedLock(dir: string): Promise<void> {
  try {
    const info = await lstat(dir)
    if (!info.isDirectory()) return
    const files = await readdir(dir)
    if (!files.length) {
      // A process may be between mkdir and writing its marker.
      if (Date.now() - info.mtimeMs < 30_000) return
    } else {
      const match = /^(\d+)-[a-f0-9]+$/.exec(files[0])
      if (files.length !== 1 || !match) return
      try {
        process.kill(Number(match[1]), 0)
        return
      } catch (err) {
        if (!hasCode(err, 'ESRCH')) return
      }
      await rm(join(dir, files[0]))
    }
    await rmdir(dir)
  } catch {
    // Contenders race to recover an abandoned lock. Retry mkdir below.
  }
}

export async function withThreadLock<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const dir = filePath + '.lock'
  const marker = join(dir, process.pid + '-' + randomBytes(8).toString('hex'))
  const deadline = Date.now() + 4000
  for (;;) {
    try {
      await mkdir(dir)
      break
    } catch (err) {
      if (!hasCode(err, 'EEXIST')) throw err
      if (Date.now() >= deadline) throw new Error('Review thread is busy. Please retry. ' + filePath)
      await recoverAbandonedLock(dir)
      await new Promise((resolve) => setTimeout(resolve, 12 + Math.random() * 24))
    }
  }
  try {
    await writeFile(marker, '', 'utf8')
    return await task()
  } finally {
    await rm(marker, { force: true })
    await rmdir(dir)
  }
}
