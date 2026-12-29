import type { OrcaWorkerApi } from 'orca/worker'
import { importNativeNotes, nativeKey, type ImportContext, type NativePreferences, type NativeScope } from './native-notes'
import { openNativeWorkspace } from './native-runtime'
import type { NativeReviewStatus } from './types'

type Dependencies = {
  storage: OrcaWorkerApi['storage']
  current(): Promise<ImportContext | null>
  serialize<T>(run: () => Promise<T>): Promise<T>
  onChange(imported: boolean): void
  connect?: typeof openNativeWorkspace
}

const off: NativeReviewStatus = { enabled: false, imported: 0 }
const POLL_MS = 15_000

function preferences(value: unknown): NativePreferences | null {
  const p = value as NativePreferences | null
  if (!p || !Number.isSafeInteger(p.since) || p.since <= 0 || typeof p.dir !== 'string' ||
      !Array.isArray(p.importedIds) ||
      !p.importedIds.every(id => typeof id === 'string' && /^thr_orca_[a-f0-9]{32}$/.test(id))) return null
  return p
}

// Only the focused local worktree can poll. A refresh checks immediately.
// Native reads and review-file writes use the same queue as panel edits.
export function createNativeBridge(deps: Dependencies) {
  const { storage, serialize, current, onChange, connect = openNativeWorkspace } = deps
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let last: { key: string; dir: string; state: NativeReviewStatus } | null = null

  async function status(scope: NativeScope): Promise<NativeReviewStatus> {
    const key = nativeKey(scope)
    if (last?.key === key && last.dir === scope.dir) return last.state
    const saved = preferences(await storage.get(key))
    if (!saved) return off
    if (saved.dir !== scope.dir) return { ...off, disabledReason: 'storageDirChanged' }
    return { enabled: true, imported: saved.importedIds.length }
  }

  function publish(key: string, dir: string, state: NativeReviewStatus, imported = false) {
    const prev = last?.key === key && last.dir === dir ? last.state : off
    last = { key, dir, state }
    if (!closed && (imported || JSON.stringify(prev) !== JSON.stringify(state))) onChange(imported)
    return state
  }

  function schedule(delay = 160) {
    if (closed) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void refresh().catch(() => {
        if (last?.state.enabled && timer === undefined) schedule(POLL_MS)
      })
    }, delay)
  }

  async function sync(ctx: ImportContext, action: 'enable' | 'disable' | 'refresh') {
    const key = nativeKey(ctx)
    const checkActive = async () => {
      if (closed) throw new Error('Plugin stopped')
      await ctx.checkActive()
    }
    await checkActive()
    clearTimeout(timer)
    timer = undefined
    // Disabling needs neither a running CLI nor access to the previous notes.
    if (action === 'disable') {
      await storage.delete(key)
      return publish(key, ctx.dir, off)
    }
    const saved = preferences(await storage.get(key))
    if (!saved && action !== 'enable') return publish(key, ctx.dir, off)
    if (saved && saved.dir !== ctx.dir) {
      await storage.delete(key)
      if (action !== 'enable') return publish(key, ctx.dir, { ...off, disabledReason: 'storageDirChanged' })
    }
    const prefs = saved?.dir === ctx.dir ? saved : null
    try {
      await checkActive()
      const host = await connect(ctx.root)
      await checkActive()
      if (!prefs) {
        // Start a new window only after the CLI succeeds. No historical import.
        await storage.set(key, { since: Date.now(), dir: ctx.dir, importedIds: [] })
        schedule(POLL_MS)
        return publish(key, ctx.dir, { enabled: true, imported: 0 })
      }
      const result = await importNativeNotes({ ...ctx, checkActive }, host, prefs)
      const changed = result.importedIds.length > prefs.importedIds.length
      if (changed) await storage.set(key, { ...prefs, importedIds: result.importedIds })
      schedule(POLL_MS)
      return publish(key, ctx.dir, {
        enabled: true,
        imported: result.importedIds.length,
        ...(result.skippedImports.length ? { skippedImports: result.skippedImports } : {})
      }, changed)
    } catch {
      // Keep local errors, command output and private notes out of panel messages.
      if (prefs && timer === undefined) schedule(POLL_MS * 2)
      return publish(key, ctx.dir, {
        enabled: Boolean(prefs), imported: prefs?.importedIds.length ?? 0, unavailable: true
      })
    }
  }

  function refresh() {
    return serialize(async () => {
      if (closed) return
      const ctx = await current()
      if (ctx) await sync(ctx, 'refresh')
      else last = null
    })
  }

  return {
    status, schedule, refresh,
    set(ctx: ImportContext, enabled: boolean) {
      return serialize(() => sync(ctx, enabled ? 'enable' : 'disable'))
    },
    close() {
      closed = true
      clearTimeout(timer)
    }
  }
}
