import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeProviderImages } from '../../src/main/lib/chat/image-normalization.ts'

test('Steer image normalization preserves SVG source text alongside rasterized PNG', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>'

  const result = await normalizeProviderImages([
    {
      type: 'image',
      mimeType: 'image/svg+xml',
      data: Buffer.from(svg).toString('base64'),
    },
  ])

  assert.equal(result.images?.length, 1)
  assert.equal(result.images?.[0]?.mimeType, 'image/png')
  assert.equal(result.sourceTextParts.length, 1)
  const sourceText = result.sourceTextParts[0] ?? ''
  assert.match(sourceText, /Attached SVG source for image/)
  assert.match(sourceText, /<svg_source>/)
  assert.match(sourceText, /<rect width="16" height="16" fill="blue"\/>/)
})
