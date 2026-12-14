import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  appendUtf8File,
  encodeUtf8,
  needsTwoByteUtf8Workaround,
  normalizeSqliteBindArgs,
  writeUtf8Atomic,
  writeUtf8File,
  writeJsonLineToWritable,
} from '../../src/main/lib/encoding/safe-utf8.ts'

test('pure JS UTF-8 encoder matches Node for representative strings', () => {
  const samples = [
    'ascii',
    'middle dot: \u00b7',
    'accent: caf\u00e9',
    'emoji: \ud83d\ude80',
    'lone high surrogate: \ud800',
    'lone low surrogate: \udc00',
  ]

  for (const sample of samples) {
    assert.deepEqual([...encodeUtf8(sample)], [...Buffer.from(sample, 'utf8')])
  }
})

test('UTF-8 atomic write preserves Latin-1 high-byte strings at the SIMD threshold', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-safe-utf8-'))
  try {
    const filePath = join(dir, 'session.json')
    const value = '\u00b7' + 'a'.repeat(1023)

    writeUtf8Atomic(filePath, value)

    assert.equal(readFileSync(filePath, 'utf8'), value)
    assert.equal(readFileSync(filePath).byteLength, 1025)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UTF-8 atomic write removes its temp file when the rename fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-safe-utf8-'))
  try {
    const filePath = join(dir, 'session.json')
    // A directory at the target makes the final rename fail, after the temp file was written.
    mkdirSync(filePath)

    assert.throws(() => writeUtf8Atomic(filePath, 'value'))

    assert.deepEqual(readdirSync(dir), ['session.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UTF-8 async write and JSONL stream writes bypass Node string encoding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-safe-utf8-'))
  try {
    const filePath = join(dir, 'events.jsonl')
    const value = '\u00b7' + 'a'.repeat(1023)

    await writeUtf8File(filePath, value)
    await appendUtf8File(filePath, `\n${value}`)

    assert.equal(readFileSync(filePath, 'utf8'), `${value}\n${value}`)

    const chunks: Buffer[] = []
    writeJsonLineToWritable({ write: (chunk: Buffer) => chunks.push(chunk) }, { value })
    assert.equal(Buffer.concat(chunks).toString('utf8'), `${JSON.stringify({ value })}\n`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite bind workaround targets only pure Latin-1 high-byte strings long enough for SIMD', () => {
  assert.equal(needsTwoByteUtf8Workaround('\u00b7' + 'a'.repeat(62)), false)
  assert.equal(needsTwoByteUtf8Workaround('\u00b7' + 'a'.repeat(63)), true)
  assert.equal(needsTwoByteUtf8Workaround('a'.repeat(128)), false)
  assert.equal(needsTwoByteUtf8Workaround('\u0100' + '\u00b7' + 'a'.repeat(126)), false)
})

test('SQLite bind argument normalization preserves public values and named parameters', () => {
  const value = '\u00b7' + 'a'.repeat(1023)
  const args = normalizeSqliteBindArgs([1, value, { $value: value, $other: null }])

  assert.equal(args[0], 1)
  assert.equal(args[1], value)
  assert.deepEqual(args[2], { $value: value, $other: null })
})
