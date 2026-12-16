import assert from 'node:assert/strict'
import test from 'node:test'

import type { Certificate } from 'electron'

import {
  certificateChainDer,
  certificateForTab,
  type TabLookupWindow,
} from '../../src/main/features/site-menu/site-certificate.ts'

function pem(bytes: number[]): string {
  const base64 = Buffer.from(bytes).toString('base64')
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`
}

function certificate(bytes: number[], issuerCert?: Certificate): Certificate {
  return { data: pem(bytes), issuerCert } as Certificate
}

function windowWithTab(tabId: number, webContents: unknown): TabLookupWindow {
  return {
    isDestroyed: () => false,
    getBrowserTab: (id) => (id === tabId ? { webContents } as never : null),
  }
}

test('certificate chain converts PEM to DER, leaf first, following issuerCert', () => {
  const root = certificate([3, 3, 3])
  const intermediate = certificate([2, 2], root)
  const leaf = certificate([1, 1, 1, 1], intermediate)
  assert.deepEqual(
    certificateChainDer(leaf).map((der) => [...der]),
    [[1, 1, 1, 1], [2, 2], [3, 3, 3]],
  )
})

test('certificate chain stops on a cycle and is empty without a certificate', () => {
  const self = certificate([9]) as Certificate & { issuerCert?: Certificate }
  self.issuerCert = self
  assert.deepEqual(certificateChainDer(self).map((der) => [...der]), [[9]])
  assert.deepEqual(certificateChainDer(null), [])
})

test('certificate comes from the tab webContents, never from the network', () => {
  const leaf = certificate([1])
  let calls = 0
  const window = windowWithTab(7, { getCertificate: () => { calls += 1; return leaf } })
  assert.deepEqual(certificateForTab(window, 7), { certificate: leaf })
  assert.equal(calls, 1)
})

test('certificate lookup reports why nothing can be shown', () => {
  const secureless = windowWithTab(7, { getCertificate: () => null })
  assert.equal(certificateForTab(secureless, 7).reason, 'not-secure')
  assert.equal(certificateForTab(secureless, 8).reason, 'unknown-tab')
  assert.equal(certificateForTab(secureless, 0).reason, 'invalid-tab')
  assert.equal(certificateForTab(null, 7).reason, 'no-window')
  assert.equal(certificateForTab(windowWithTab(7, {}), 7).reason, 'unsupported-electron')
  const destroyed: TabLookupWindow = { isDestroyed: () => true }
  assert.equal(certificateForTab(destroyed, 7).reason, 'no-window')
})
