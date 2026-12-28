import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { getThreadsDirPath } from './store'

/** Watch the parent entries too. Git can create or replace the entire threads directory. */
export function createThreadWatcher(onChange: () => void) {
  const handles: FSWatcher[] = []
  let target = ''
  let root = ''
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let needsRebuild = false

  function clear(): void {
    clearTimeout(timer)
    clearTimeout(retry)
    for (const handle of handles.splice(0)) handle.close()
    needsRebuild = false
  }

  function schedule(rebuild: boolean): void {
    if (closed) return
    needsRebuild ||= rebuild
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (needsRebuild) install()
      onChange()
    }, 180)
  }

  function install(): void {
    clear()
    if (!target || closed) return
    const chain = [target]
    while (chain[0] !== root) chain.unshift(dirname(chain[0]))
    for (const [i, path] of chain.entries()) {
      const next = chain[i + 1] ? basename(chain[i + 1]) : null
      try {
        const handle = watch(path, (_, name) => {
          if (!handles.includes(handle)) return
          if (!name || (next ? name === next : name === basename(path))) {
            schedule(true)
          } else if (!next && name.endsWith('.json')) {
            // Include the trailing event of a burst, even immediately after our own save.
            schedule(false)
          }
        })
        handle.on('error', () => {
          if (handles.includes(handle)) schedule(true)
        })
        handles.push(handle)
      } catch (err) {
        // A missing child is normal. The nearest existing parent will report its creation.
        if (!handles.length || (err as { code?: string }).code !== 'ENOENT') {
          retry = setTimeout(() => schedule(true), 3000)
        }
        break
      }
    }
  }

  return {
    follow(workspacePath: string | null, storageDir: string) {
      if (closed) return
      const dir = workspacePath ? getThreadsDirPath(workspacePath, storageDir) : ''
      if (target === dir) return
      root = workspacePath ? resolve(workspacePath) : ''
      target = dir
      install()
    },
    close() {
      closed = true
      clear()
    }
  }
}
