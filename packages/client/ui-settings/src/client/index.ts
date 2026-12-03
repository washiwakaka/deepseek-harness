/** Shared configuration forms and their Host describe mirror. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: the ctx.remote merge and the carrier's `connection/reset`
// lifecycle event, all through the assembly package.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only pair supplying `$on` and its key face without dragging a build
// artifact into the Host graph (rationale beside the same pair in
// config-form.ts).
import type {} from '@deepseek-ai/dsh-api-remotes/types'
import type {} from '@deepseek-ai/dsh-settings/types'
import { SettingsSchemaService } from './schema.ts'
import { ConfigForms } from './config-form.ts'
import { SettingsDescribeMirror } from './settings-mirror.ts'

export type {
  SettingsLauncherOwnerProps, SettingsGeneralItemOwnerProps, SettingsGeneralGroupOwnerProps, SettingsGeneralGroupItemSlot,
  SettingsHeaderOwnerProps, SettingsOnboardingOwnerProps, SettingsNoticeOwnerProps, SettingsSectionIconOwnerProps,
  SettingsSectionOwnerProps, SettingsSectionViewProps, SettingsTriggerOwnerProps,
} from './contract/slots.ts'
export type { ConfigForms } from './config-form.ts'
export type { ConfigForm, ConfigFormSnapshot } from './config-form-types.ts'
export type { SettingsSchemaService } from './schema.ts'
export type { SchemaNode } from './schema.ts'
export type {
  SettingsDescribeFace, SettingsDescribeView, SettingsMirrorSnapshot,
} from './settings-mirror.ts'

/**
 * Required services: the Remote namespace the mirror reads through and the
 * forwarded settings invalidation it refreshes on.
 */
export const inject = ['remote', 'remote.settings']

/** Provide shared forms and refresh them on document changes and reconnects.
 * @param ctx Client provider context.
 */
export function apply(ctx: Context): void {
  const schema = new SettingsSchemaService(ctx)
  // Persistence policy: every authenticated browser persists through the Host document
  // (.agents/notes/implemented/bug-fix/2026-09-15-authenticated-browser-host-preferences.md).
  const mirror = new SettingsDescribeMirror(ctx)
  let gatedByAccess = ctx.get('remoteAccess') !== undefined
  let accessAllowed = false
  ctx.effect(() => {
    const disposers = [
      ctx.remote.$on('settings/document-updated', () => {
        if (!gatedByAccess || accessAllowed) void mirror.load()
      }),
      ctx.on('connection/reset', () => {
        if (!gatedByAccess || accessAllowed) void mirror.load()
      }),
    ]
    // The first connection also emits connection/reset, so startup normally
    // costs two reads (budgeted in startup-rpc-budget.e2e.ts). The in-flight
    // fold does not merge them into one; it guarantees at most one pending
    // read at a time and that no invalidation arriving mid-read is lost.
    if (ctx.get('remoteAccess') === undefined) void mirror.ensure()
    return () => { for (const dispose of disposers) dispose() }
  }, 'ui-settings: describe mirror invalidations')
  ctx.inject(['remoteAccess'], (accessCtx) => {
    gatedByAccess = true
    accessAllowed = false
    let watching = false
    accessCtx.effect(() => {
      const dispose = accessCtx.remoteAccess.whenAccess('settings/describe', () => {
        accessAllowed = true
        const snap = mirror.getSnapshot()
        // On initial synchronous grant (e.g. owner startup), reuse any healthy ready/loading read;
        // on a later false -> true transition (e.g. sign-in) or prior error, always reload fresh settings.
        if (watching || snap.status === 'idle' || snap.error !== null) {
          if (watching) mirror.reset()
          void mirror.load()
        }
        return () => {
          accessAllowed = false
          // Defer notification by one microtask so sibling access revocations
          // finish disposing their slot controllers before subscribers update.
          queueMicrotask(() => { if (!accessAllowed) mirror.reset() })
        }
      })
      watching = true
      return () => {
        dispose()
        gatedByAccess = false
        accessAllowed = false
      }
    }, 'ui-settings: describe mirror access')
  })
  new ConfigForms(ctx, { mirror, schema, shouldAutoEnsure: () => !gatedByAccess || accessAllowed })
}
