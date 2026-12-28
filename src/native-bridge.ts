import type { OrcaWorkerApi } from 'orca/worker'
import {
  nativeKey,
  nativeViewChanged,
  resolveNativeEditedCard,
  selectedNativeEdit,
  synchronizeNotes,
  type NativePreferences,
  type NativeScope
} from './native-notes'
import { openNativeWorkspace } from './native-runtime'
import { t } from './i18n'
import type { NativeReviewStatus, ResolvedLanguage, ReviewAuthor } from './types'

export type NativeContext = NativeScope & {
  language: ResolvedLanguage
  showResolved: boolean
  getAuthor(): Promise<{ author: ReviewAuthor; headCommit: string | null }>
  checkActive(): Promise<void>
}

type Dependencies = {
  storage: OrcaWorkerApi['storage']
  current(): Promise<NativeContext | null>
  serialize<T>(run: () => Promise<T>): Promise<T>
  onChange(imported: boolean): void
  connect?: typeof openNativeWorkspace
}

const off: NativeReviewStatus = { enabled: false, shown: 0, edited: 0 }

function preferences(value: unknown): NativePreferences | null {
  const p = value as NativePreferences | null
  if (
    !p ||
    !Number.isSafeInteger(p.since) ||
    p.since <= 0 ||
    typeof p.dir !== 'string' ||
    !Array.isArray(p.displayed) ||
    !p.displayed.every((id) => typeof id === 'string')
  ) {
    return null
  }
  return p
}

// All work goes through the same queue as ordinary thread writes. Only an opted-in,
// currently focused local worktree has a timer. The plugin API has no native note event.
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
    if (saved.cleanupPending) return { ...off, cleanupPending: true }
    if (saved.dir !== scope.dir) return { ...off, disabledReason: 'storageDirChanged' }
    return { ...off, enabled: true }
  }

  function publish(key: string, dir: string, state: NativeReviewStatus, imported = false) {
    const prev = last?.key === key && last.dir === dir ? last.state : off
    last = { key, dir, state }
    if (!closed && (imported || JSON.stringify(prev) !== JSON.stringify(state))) onChange(imported)
    return state
  }

  function schedule(poll = false, delay = poll ? 3500 : 160) {
    if (closed || (poll && timer !== undefined)) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void serialize(async () => {
        if (closed) return
        const ctx = await current()
        if (ctx) await sync(ctx, poll ? 'poll' : 'update')
        else last = null
      }).catch(() => {
        if (last?.state.enabled) schedule(true, 12_000)
      })
    }, delay)
  }

  async function sync(ctx: NativeContext, action: 'enable' | 'disable' | 'restore' | 'poll' | 'update') {
    const key = nativeKey(ctx)
    let saved = preferences(await storage.get(key))
    const checkActive = async () => {
      if (closed) throw new Error('Plugin stopped')
      await ctx.checkActive()
    }
    await checkActive()
    if (!saved && action !== 'enable') return publish(key, ctx.dir, off)
    const dirChanged = Boolean(saved && saved.dir !== ctx.dir)
    const disabling = action === 'disable' || dirChanged || Boolean(saved?.cleanupPending)
    try {
      const host = await connect(ctx.root)
      await checkActive()
      if (!saved) {
        saved = { since: Date.now(), dir: ctx.dir, displayed: [] }
        await storage.set(key, saved)
      }
      if (
        !disabling &&
        action === 'poll' &&
        last?.key === key &&
        last.dir === ctx.dir &&
        !last.state.unavailable &&
        !nativeViewChanged(host, saved, last.state.shown)
      ) {
        schedule(true)
        return last.state
      }
      const result = await synchronizeNotes({
        ...ctx,
        checkActive,
        host,
        preferences: saved,
        disable: disabling,
        restore: action === 'restore'
      })
      if (disabling) {
        await storage.delete(key)
        return publish(key, ctx.dir, {
          ...off,
          edited: result.edited,
          ...(result.editedThreads.length ? { editedThreads: result.editedThreads } : {}),
          ...(dirChanged ? { disabledReason: 'storageDirChanged' } : {})
        })
      }
      if (JSON.stringify(saved.displayed) !== JSON.stringify(result.displayed)) {
        await storage.set(key, { ...saved, displayed: result.displayed })
      }
      schedule(true)
      return publish(
        key,
        ctx.dir,
        {
          enabled: true,
          shown: result.shown,
          edited: result.edited,
          ...(result.editedThreads.length ? { editedThreads: result.editedThreads } : {}),
          ...(result.skippedImports.length ? { skippedImports: result.skippedImports } : {})
        },
        result.imported > 0
      )
    } catch {
      // Never send raw local transport errors, profile paths or private notes to the panel.
      // Disable imports immediately even when offline. Keep only the old scope
      // so an explicit refresh can finish cleaning up the original cards.
      if (disabling && saved) await storage.set(key, { ...saved, displayed: [], cleanupPending: true })
      const enabled = Boolean(saved) && !disabling
      if (enabled) schedule(true, 15_000)
      return publish(key, ctx.dir, {
        ...off,
        enabled,
        unavailable: true,
        ...(disabling && saved ? { cleanupPending: true } : {}),
        ...(dirChanged ? { disabledReason: 'storageDirChanged' } : {})
      })
    }
  }

  return {
    status,
    schedule,
    refresh() {
      return serialize(async () => {
        const ctx = await current()
        if (ctx) await sync(ctx, 'restore')
      })
    },
    set(ctx: NativeContext, enabled: boolean) {
      return serialize(() => sync(ctx, enabled ? 'enable' : 'disable'))
    },
    readEdit(ctx: NativeContext, threadId: string, expectedEdit: string) {
      return serialize(async () => {
        const saved = preferences(await storage.get(nativeKey(ctx)))
        if (closed || !saved || saved.dir !== ctx.dir || saved.cleanupPending || !expectedEdit) {
          throw new Error(t(ctx.language, 'nativeEditChanged'))
        }
        await ctx.checkActive()
        const host = await connect(ctx.root)
        await ctx.checkActive()
        const note = selectedNativeEdit({ ...ctx, host, preferences: saved }, threadId, expectedEdit)
        return { body: note.body }
      })
    },
    resolveEdit(ctx: NativeContext, threadId: string, action: 'push' | 'restore', expectedEdit?: string) {
      return serialize(async () => {
        const key = nativeKey(ctx)
        const saved = preferences(await storage.get(key))
        const checkActive = async () => {
          if (closed) throw new Error('Plugin stopped')
          await ctx.checkActive()
        }
        await checkActive()
        if (!saved || saved.dir !== ctx.dir || saved.cleanupPending) {
          throw new Error(t(ctx.language, 'nativeEditChanged'))
        }
        const host = await connect(ctx.root)
        await checkActive()
        const { updatedGit } = await resolveNativeEditedCard({
          ...ctx,
          checkActive,
          host,
          preferences: saved,
          threadId,
          expectedEdit,
          action
        })
        const refreshedHost = await connect(ctx.root)
        await checkActive()
        const result = await synchronizeNotes({
          ...ctx,
          checkActive,
          host: refreshedHost,
          preferences: saved,
          restore: true
        })
        if (JSON.stringify(saved.displayed) !== JSON.stringify(result.displayed)) {
          await storage.set(key, { ...saved, displayed: result.displayed })
        }
        schedule(true)
        return publish(
          key,
          ctx.dir,
          {
            enabled: true,
            shown: result.shown,
            edited: result.edited,
            ...(result.editedThreads.length ? { editedThreads: result.editedThreads } : {}),
            ...(result.skippedImports.length ? { skippedImports: result.skippedImports } : {})
          },
          updatedGit || result.imported > 0
        )
      })
    },
    close() {
      closed = true
      clearTimeout(timer)
    }
  }
}
