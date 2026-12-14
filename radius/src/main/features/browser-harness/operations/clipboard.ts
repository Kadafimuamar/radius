import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import { electronClipboard } from '@main/lib/electron-clipboard'

import { browserSessions } from '../session/index.ts'

import {
  parseBrowserClipboardItemsInput,
  parseBrowserTypeInput,
} from './browser-harness-inputs.ts'

export async function clipboardReadText(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
): Promise<Record<string, unknown>> {
  await browserSessions.for(context).ensureActivePage(context, { readOnly: true })
  const text = await electronClipboard.readText()
  return {
    ok: true,
    text,
    charCount: text.length,
  }
}

export async function clipboardRead(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
): Promise<Record<string, unknown>> {
  await browserSessions.for(context).ensureActivePage(context, { readOnly: true })
  const items = await electronClipboard.read()
  return {
    ok: true,
    itemCount: items.length,
    items,
  }
}

export async function clipboardWrite(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const items = parseBrowserClipboardItemsInput(input)
  await browserSessions.for(context).ensureActivePage(context)
  let entryCount = 0
  for (const item of items) {
    entryCount += item.entries.length
  }
  await electronClipboard.write(items)
  return {
    ok: true,
    itemCount: items.length,
    entryCount,
  }
}

export async function clipboardWriteText(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { text } = parseBrowserTypeInput(input)
  await browserSessions.for(context).ensureActivePage(context)
  await electronClipboard.writeText(text)
  return {
    ok: true,
    charCount: text.length,
  }
}
