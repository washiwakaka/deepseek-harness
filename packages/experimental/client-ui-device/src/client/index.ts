/** Browser entry: mounts the `device` Remote and registers the sidebar footer device panel. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import deviceRemote from '@deepseek-ai/dsh-experimental-api-device/remote'
import { mountDeviceUi } from './mount.ts'

export { inject } from './mount.ts'

/**
 * Register local-device dictionaries and the sidebar footer action button.
 * @param ctx - Client Context with the declared `inject` services available.
 * @returns disposer that withdraws the UI and the Remote mount.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountDeviceUi(ctx, deviceRemote)
}
