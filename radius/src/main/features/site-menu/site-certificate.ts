// Reads the certificate for a native browser tab's committed page from the
// Electron fork (`webContents.getCertificate()`), which returns the chain
// Chromium verified when the page loaded. Radius used to open its own
// `tls.connect()` to the host instead, which could show a different chain
// than the one the page actually used.

import type { BrowserTab, Certificate } from 'electron'

type CertificateCapableWebContents = {
  // Fork API: the chain Chromium verified for the committed page.
  getCertificate?: () => Certificate | null
}

export type TabLookupWindow = {
  isDestroyed: () => boolean
  getBrowserTab?: (tabId: number) => Pick<BrowserTab, 'webContents'> | null
}

// `Certificate.data` is PEM; `SFCertificatePanel` wants DER, leaf first.
// The fork links issuers through `issuerCert`, walking the chain Chromium
// verified for the page.
export function certificateChainDer(leaf: Certificate | null | undefined): Buffer[] {
  const chain: Buffer[] = []
  const seen = new Set<Certificate>()
  let current = leaf ?? null
  while (current && !seen.has(current)) {
    seen.add(current)
    const base64 = String(current.data ?? '')
      .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
      .replace(/\s+/g, '')
    if (base64) chain.push(Buffer.from(base64, 'base64'))
    current = current.issuerCert ?? null
  }
  return chain
}

export function certificateForTab(
  window: TabLookupWindow | null,
  tabId: number,
): { certificate: Certificate | null; reason?: string } {
  if (!window || window.isDestroyed()) return { certificate: null, reason: 'no-window' }
  if (!Number.isInteger(tabId) || tabId <= 0) return { certificate: null, reason: 'invalid-tab' }
  const tab = window.getBrowserTab?.(tabId) ?? null
  const contents = tab?.webContents as (CertificateCapableWebContents | null | undefined)
  if (!contents) return { certificate: null, reason: 'unknown-tab' }
  if (typeof contents.getCertificate !== 'function') {
    return { certificate: null, reason: 'unsupported-electron' }
  }
  const certificate = contents.getCertificate()
  return certificate ? { certificate } : { certificate: null, reason: 'not-secure' }
}
