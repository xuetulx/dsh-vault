/**
 * dsh-vault — Host plugin entry.
 * 版本: v1.4.1
 * Registers four Agent tools and the settings-page HTTP routes; all behavior
 * lives in lib/.
 *
 * This is an independent plugin; it does NOT reuse dsh-config-manager.
 */
import { createTools } from './lib/tools.js'
import { createRoutes } from './lib/routes.js'
import { createServicePluginDriver } from './lib/plugin-drivers.js'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Row id must match cordis.patch.yml `id`.
export const name = 'dsh-vault'

// Service readiness is handled by the nested ctx.inject() calls below. Using
// ctx.get() here would snapshot the service table at apply time: on a restart
// where webServer mounts later, the routes would be skipped silently and the
// settings page would receive HTTP 404 ("not found").
export const inject = []

export function apply(ctx, config) {
  const cfg = {
    processHome: config?.processHome || process.env.DSH_PROCESS_HOME || '',
    userHome: config?.userHome || process.env.DSH_USER_HOME || '',
    outputDir: config?.outputDir || '',
    deflateLevel: config?.deflateLevel ?? 1,
    profile: config?.profile || process.env.DSH_PROFILE || '',
    profileDir: config?.profileDir || process.env.DSH_PROFILE_DIR || '',
    installDir: config?.installDir || process.env.DSH_INSTALL_DIR || '',
  }
  const installerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'scripts', 'install.ps1')
  let pluginManager = null
  const getPluginDriver = () => pluginManager ? createServicePluginDriver(pluginManager) : null

  // The manager may appear/reload after this plugin. Keep a live reference and
  // build a fresh adapter for each apply so a replaced service is never stale.
  ctx.inject(['pluginManager'], (child) => {
    child.effect(() => {
      const service = child.pluginManager
      pluginManager = service
      return () => {
        if (pluginManager === service) pluginManager = null
      }
    }, 'config-vault: plugin-manager')
  })

  // 1) Agent tools — wait for the optional `tools` service instead of taking a
  // snapshot, and re-register if that service is replaced.
  ctx.inject(['tools'], (ctx) => {
    ctx.effect(() => {
      const disposers = createTools(cfg, { getPluginDriver }).map((def) => ctx.tools.register(def))
      return () => {
        for (const d of disposers.reverse()) d?.()
      }
    }, 'config-vault: tools')
  })

  // 2) HTTP routes for the settings page — wait for `webServer`. Route
  // registration order does not matter once the service exists, but applying
  // before it exists loses the routes until the next reload.
  ctx.inject(['webServer'], (ctx) => {
    ctx.effect(() => {
      const { routes, dispose } = createRoutes(cfg, installerPath, { getPluginDriver })
      const routeDisposers = routes.map((route) => ctx.webServer.register(route))
      return () => {
        for (const d of routeDisposers.reverse()) d?.()
        dispose()
      }
    }, 'config-vault: routes')
  })
}
