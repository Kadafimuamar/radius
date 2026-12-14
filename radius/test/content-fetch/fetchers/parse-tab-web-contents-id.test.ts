import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseTabWebContentsId } from '../../../src/main/lib/content-fetch/fetchers/webcontents-exec.ts'

test('parseTabWebContentsId parses prefixed and bare ids', () => {
  assert.equal(parseTabWebContentsId('tab:42'), 42)
  assert.equal(parseTabWebContentsId('42'), 42)
})

test('parseTabWebContentsId returns undefined for unusable input', () => {
  assert.equal(parseTabWebContentsId('tab:abc'), undefined)
  assert.equal(parseTabWebContentsId(undefined), undefined)
})
