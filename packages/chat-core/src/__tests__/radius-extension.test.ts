import { describe, expect, it } from 'vitest'
import {
  RADIUS_EXTENSION_API_VERSION,
  RADIUS_EXTENSION_PROTOCOL,
  assertRadiusExtensionPermission,
  defineRadiusExtensionManifest,
  getRadiusExtensionDeclaredPermissions,
  getRadiusExtensionEffectivePermissions,
  hasRadiusExtensionPermission,
  type RadiusExtensionModule,
} from '../index'

describe('Radius extension SDK manifest', () => {
  it('adds protocol defaults and validates required identity fields', () => {
    const manifest = defineRadiusExtensionManifest({
      id: 'radius.test.extension',
      name: 'Test extension',
    })

    expect(manifest).toMatchObject({
      protocol: RADIUS_EXTENSION_PROTOCOL,
      apiVersion: RADIUS_EXTENSION_API_VERSION,
      id: 'radius.test.extension',
      name: 'Test extension',
      permissions: [],
    })
  })

  it('derives explicit UI permissions from renderer, panel, and command contributions', () => {
    const manifest = defineRadiusExtensionManifest({
      id: 'radius.test.ui',
      name: 'UI extension',
      permissions: ['browser.tabs.read'],
      ui: {
        renderers: [{
          slot: 'tool.kind.terminal',
          entry: { path: './terminal-renderer.tsx' },
        }],
        panels: [{
          id: 'radius.test.sidebar',
          title: 'Sidebar',
          placement: 'right-sidebar',
          entry: { path: './sidebar.tsx' },
          permissions: ['browser.page.read'],
        }],
        commands: [{
          id: 'radius.test.capture',
          title: 'Capture current page',
          source: 'command-palette',
          permissions: ['agent.context'],
        }],
      },
    })

    expect(getRadiusExtensionDeclaredPermissions(manifest)).toEqual([
      'browser.tabs.read',
      'ui.renderers',
      'ui.panels',
      'browser.page.read',
      'ui.commands',
      'agent.context',
    ])
  })

  it('expands broad permissions into effective host capability checks', () => {
    const manifest = defineRadiusExtensionManifest({
      id: 'radius.test.permissions',
      name: 'Permission extension',
      permissions: ['shell', 'network'],
    })

    expect(getRadiusExtensionEffectivePermissions(manifest)).toEqual([
      'shell',
      'shell.run',
      'shell.approve',
      'network',
      'network.request',
    ])
    expect(hasRadiusExtensionPermission(manifest, 'shell.run')).toBe(true)
    expect(() => assertRadiusExtensionPermission(manifest, 'secrets')).toThrow(
      'Radius extension radius.test.permissions has not declared permission: secrets',
    )
  })

  it('types extension modules around a granted host capability surface', () => {
    const module: RadiusExtensionModule = {
      manifest: defineRadiusExtensionManifest({
        id: 'radius.test.module',
        name: 'Module extension',
        permissions: ['agent.context'],
      }),
      activate: (context) => {
        context.logger.info('activated', { extensionId: context.manifest.id })
        return context.agent.registerContextProvider({
          id: 'radius.test.context',
          title: 'Test context',
          provideContext: () => [{ content: 'hello from Radius' }],
        })
      },
    }

    expect(module.manifest.id).toBe('radius.test.module')
    expect(typeof module.activate).toBe('function')
  })

  it('rejects manifests with unsupported protocol versions', () => {
    expect(() => defineRadiusExtensionManifest({
      protocol: 'other.protocol' as typeof RADIUS_EXTENSION_PROTOCOL,
      id: 'radius.test.bad',
      name: 'Bad extension',
    })).toThrow('Unsupported Radius extension protocol')
  })
})
