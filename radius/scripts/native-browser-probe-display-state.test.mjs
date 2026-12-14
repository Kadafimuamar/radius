import assert from 'node:assert/strict'
import test from 'node:test'
import { unreleasedProbeDisplays, probeDisplayWasRemoved, assertProbeDisplayInventory, assertProbeDisplayIsolation, assertProbeDisplayPreflight } from './native-browser-probe-display-state.mjs'

test('only exact recorded terminal display identities block a new probe', () => {
  const inventory = [{ displayID: 11, name: 'owned' }, { displayID: 12, name: 'other' }]
  const leases = [{ displayID: 11, name: 'owned', output: 'failed' },
    { displayID: 12, name: 'different identity' }, { displayID: 13, name: 'removed' }]
  assert.deepEqual(unreleasedProbeDisplays(inventory, leases), [leases[0]])
  assert.deepEqual(unreleasedProbeDisplays(inventory, []), [])
  assert.deepEqual(unreleasedProbeDisplays([{ displayID: 11, name: 'owned (2)' }], leases), [leases[0]])
  assert.deepEqual(unreleasedProbeDisplays(inventory, [{ displayID: 99 }]), [])
})
test('terminal child success cannot substitute for native display removal', () => {
  const inventory = [{ displayID: 11, name: 'owned' }]
  assert.equal(probeDisplayWasRemoved(inventory, 11), false)
  assert.equal(probeDisplayWasRemoved(inventory, 12), true)
  assert.throws(() => probeDisplayWasRemoved([], 11))
  assert.throws(() => probeDisplayWasRemoved(inventory, undefined))
  assert.throws(() => unreleasedProbeDisplays(null, []))
})

function isolated() {
  const original = { displayID: 13, isMain: true, frameX: 0, frameY: 0,
    frameWidth: 1920, frameHeight: 1080, currentRefreshHz: 60 }
  const target = { displayID: 14, isMain: false, frameX: 1920, frameY: -720,
    frameWidth: 2880, frameHeight: 1800, currentRefreshHz: 100 }
  return { before: [original], inventory: [{ ...original }, target], lease: {
    displayID: 14, refreshHz: 100, pointBounds: { x: 1920, y: -720, width: 2880, height: 1800 },
  } }
}
const verify = value => assertProbeDisplayIsolation(value.before, value.inventory, value.lease)

test('separate display preserves existing main display and AppKit point geometry', () => {
  const data = isolated(), unchanged = globalThis.structuredClone(data), result = verify(data)
  assert.equal(result.nonMain, true)
  assert.equal(result.noDisplayOverlap, true)
  assert.equal(result.mainDisplayID, 13)
  assert.equal(result.preexistingDisplaysPreserved, 1)
  assert.deepEqual(result.pointBounds, data.lease.pointBounds)
  assert.deepEqual(data, unchanged)
})
test('headless fallback replacement cannot be called isolated', () => {
  const data = isolated()
  data.inventory = [{ ...data.inventory[1], isMain: true, frameX: 0, frameY: 0 }]
  data.lease.pointBounds.x = 0; data.lease.pointBounds.y = 0
  assert.throws(() => verify(data), /became the main display/)
})
test('disappeared original display fails even if another display became main', () => {
  const data = isolated(); data.inventory[0].displayID = 99
  assert.throws(() => verify(data), /preexisting display 13 disappeared/)
})
test('a preexisting display cannot masquerade as the fresh lease', () => {
  const data = isolated(); data.lease.displayID = 13
  assert.throws(() => verify(data), /reuses a preexisting display/)
})
test('missing leased display aborts before a window can be launched', () => {
  const data = isolated(); data.inventory.pop()
  assert.throws(() => verify(data), /not online/)
})
test('changes to original display origin dimensions or refresh are rejected', () => {
  for (const key of ['frameX', 'frameY', 'frameWidth', 'frameHeight', 'currentRefreshHz']) {
    const data = isolated(); data.inventory[0][key] += 1
    assert.throws(() => verify(data), /changed configuration/, key)
  }
})
test('changed main ownership is rejected even when the lease is not main', () => {
  const data = isolated(); data.inventory[0].isMain = false
  data.inventory.push({ ...data.before[0], displayID: 15, isMain: true, frameX: -1920 })
  assert.throws(() => verify(data), /changed configuration/)
})
test('overlap with an original or concurrently added display is rejected', () => {
  const data = isolated(); data.inventory[1].frameX = 1919; data.lease.pointBounds.x = 1919
  assert.throws(() => verify(data), /overlaps display 13/)
  const other = isolated()
  other.inventory.push({ ...other.inventory[1], displayID: 77 })
  assert.throws(() => verify(other), /overlaps display 77/)
})
test('an unexpected non-overlapping nonlease display also fails closed', () => {
  const data = isolated()
  data.inventory.push({ ...data.inventory[1], displayID: 77, frameX: 4800 })
  assert.throws(() => verify(data), /unexpected extra nonlease displays/)
})
test('touching display edges and negative AppKit coordinates are valid', () => {
  const data = isolated(); data.inventory[1].frameX = -2880; data.lease.pointBounds.x = -2880
  assert.equal(verify(data).noDisplayOverlap, true)
})
test('stale lease geometry cannot authorize current window placement', () => {
  for (const key of ['x', 'y', 'width', 'height']) {
    const data = isolated(); data.lease.pointBounds[key] += 0.5
    assert.throws(() => verify(data), /metadata does not match/, key)
  }
})
test('advertised low or changed refresh does not become a high-refresh pass', () => {
  for (const rate of [0, 60, 99, NaN, Infinity]) {
    const data = isolated(); data.lease.refreshHz = rate
    assert.throws(() => verify(data), /required100Hz/)
  }
  const data = isolated(); data.inventory[1].currentRefreshHz = 120
  assert.throws(() => verify(data), /required100Hz/)
  data.lease.refreshHz = 120; assert.equal(verify(data).refreshHz, 120)
})
test('missing or malformed inventories fail closed', () => {
  for (const property of ['before', 'inventory']) {
    for (const value of [null, undefined, [], {}]) {
      const data = isolated(); data[property] = value
      assert.throws(() => verify(data), /inventory missing/)
    }
  }
})
test('invalid display IDs duplicate IDs and ambiguous main displays fail', () => {
  for (const id of [0, -1, 1.5, '14', NaN, Infinity, 2 ** 32, Number.MAX_SAFE_INTEGER + 1]) {
    const data = isolated(); data.inventory[1].displayID = id
    assert.throws(() => verify(data), /inventory invalid/)
    const lease = isolated(); lease.lease.displayID = id
    assert.throws(() => verify(lease), /lease identity\/bounds missing/)
  }
  const duplicated = isolated(); duplicated.inventory.push({ ...duplicated.inventory[1] })
  assert.throws(() => verify(duplicated), /inventory invalid/)
  for (const main of [true, false]) {
    const data = isolated(); data.inventory.forEach(d => { d.isMain = main })
    assert.throws(() => verify(data), /main display ambiguous/)
  }
})
test('nonfinite empty negative and overflowing rectangles cannot authorize a display', () => {
  for (const [key, value] of [['frameX', NaN], ['frameY', Infinity], ['frameWidth', 0],
    ['frameHeight', -1], ['frameX', Number.MAX_VALUE]]) {
    const data = isolated(); data.inventory[1][key] = value
    if (key === 'frameX' && value === Number.MAX_VALUE) data.inventory[1].frameWidth = Number.MAX_VALUE
    assert.throws(() => verify(data), /inventory invalid/)
  }
  const missing = isolated(); missing.lease.pointBounds = null
  assert.throws(() => verify(missing), /lease identity\/bounds missing/)
})

function coexistence() {
  const data = isolated()
  data.before[0].name = 'Foreign persistent lab'
  data.inventory[0].name = 'Foreign persistent lab'
  data.inventory[1].name = 'New owned lease'
  const original = { displayID: 13, vendor: 0x4344, model: 0x101, main: true,
    x: 0, y: 0, width: 1920, height: 1080 }
  return { before: { online: [original], screens: data.before },
    leased: { online: [{ ...original }, { ...original, displayID: 14, main: false,
      x: 1920, width: 2880, height: 1800 }], screens: data.inventory }, lease: data.lease }
}
const verifyCoexistence = data => {
  assertProbeDisplayPreflight(data.before)
  assertProbeDisplayInventory(data.leased)
  return assertProbeDisplayIsolation(data.before.screens, data.leased.screens, data.lease)
}

test('headless fallback is rejected before lease creation even when its display ID changes', () => {
  for (const displayID of [20, 23]) {
    const data = coexistence().before
    Object.assign(data.online[0], { displayID, vendor: 0x756e6b6e, model: 0x76697274 })
    Object.assign(data.screens[0], { displayID, name: '', currentRefreshHz: 60 })
    assert.doesNotThrow(() => assertProbeDisplayInventory(data))
    assert.throws(() => assertProbeDisplayPreflight(data), /headless fallback is the main display/)
  }
})

test('a stable foreign lab may remain the sole original main alongside a fresh isolated lease', () => {
  const data = coexistence(), unchanged = globalThis.structuredClone(data)
  assert.deepEqual(assertProbeDisplayPreflight(data.before), {
    mainDisplayID: 13, displayCount: 1, labDisplayCount: 1,
  })
  const evidence = verifyCoexistence(data)
  assert.equal(evidence.mainDisplayID, 13)
  assert.equal(evidence.displayID, 14)
  assert.equal(evidence.preexistingDisplaysPreserved, 1)
  assert.equal(evidence.nonMain, true)
  assert.equal(evidence.noDisplayOverlap, true)
  assert.equal(evidence.refreshHz, 100)
  assert.deepEqual(data, unchanged)
})

test('preflight requires fresh CG/AppKit geometry, including unequal heights and negative origins', () => {
  const data = coexistence()
  data.leased.online[1].x = -2880; data.leased.online[1].y = 100
  data.leased.screens[1].frameX = -2880; data.leased.screens[1].frameY = -820
  data.lease.pointBounds.x = -2880; data.lease.pointBounds.y = -820
  assert.equal(verifyCoexistence(data).noDisplayOverlap, true)
  data.leased.online.reverse()
  assert.equal(verifyCoexistence(data).displayID, 14)
  data.leased.screens[1].frameY = 100
  assert.throws(() => verifyCoexistence(data), /CG\/AppKit geometry disagrees/)
})

test('preflight reserves a slot for the lease: zero through seven labs pass, eight or more fail', () => {
  for (let count = 0; count <= 9; count++) {
    const data = coexistence(), original = data.before.online[0], screen = data.before.screens[0]
    if (count === 0) original.vendor = 1
    for (let i = 1; i < count; i++) {
      data.before.online.push({ ...original, displayID: 100 + i, main: false, x: -1920 * i })
      data.before.screens.push({ ...screen, displayID: 100 + i, isMain: false, frameX: -1920 * i })
    }
    if (count >= 8) {
      assert.throws(() => assertProbeDisplayPreflight(data.before), /lab display capacity exhausted/)
    } else {
      assert.equal(assertProbeDisplayPreflight(data.before).labDisplayCount, count)
      data.leased.online = [...globalThis.structuredClone(data.before.online), data.leased.online[1]]
      data.leased.screens = [...globalThis.structuredClone(data.before.screens), data.leased.screens[1]]
      assert.equal(verifyCoexistence(data).preexistingDisplaysPreserved, Math.max(1, count))
    }
  }
})

test('lab capacity is based on vendor and model, never names or all-display count', () => {
  const data = coexistence().before
  for (let i = 1; i <= 8; i++) {
    data.online.push({ ...data.online[0], displayID: 100 + i, main: false, x: -1920 * i,
      ...(i % 2 ? { vendor: 1 } : { model: 1 }) })
    data.screens.push({ ...data.screens[0], displayID: 100 + i, isMain: false, frameX: -1920 * i })
  }
  assert.deepEqual(assertProbeDisplayPreflight(data), { mainDisplayID: 13, displayCount: 9, labDisplayCount: 1 })
})

test('missing or one-sided display observations cannot pass coexistence preflight', () => {
  for (const inventory of [undefined, null, {}, [], { online: [], screens: [] }]) {
    assert.throws(() => assertProbeDisplayPreflight(inventory), /inventory missing/)
  }
  for (const key of ['online', 'screens']) {
    for (const value of [undefined, null, [], {}]) {
      const data = coexistence().before; data[key] = value
      assert.throws(() => assertProbeDisplayPreflight(data), /inventory missing/)
    }
    const missing = coexistence().leased; missing[key].pop()
    assert.throws(() => assertProbeDisplayPreflight(missing), /inconsistent: missing displays/)
    const replaced = coexistence().leased; replaced[key][1].displayID = 99
    assert.throws(() => assertProbeDisplayPreflight(replaced), /inconsistent: missing displays/)
  }
})

test('both inventory sources reject malformed entries and invalid or duplicated IDs', () => {
  for (const key of ['online', 'screens']) {
    for (const entry of [null, undefined, {}, 1, 'display']) {
      const data = coexistence().before; data[key][0] = entry
      assert.throws(() => assertProbeDisplayPreflight(data), /inventory invalid/)
    }
    for (const id of [undefined, null, 0, -1, 1.5, '13', NaN, Infinity, 2 ** 32]) {
      const data = coexistence().before; data[key][0].displayID = id
      assert.throws(() => assertProbeDisplayPreflight(data), /inventory invalid/)
    }
    const duplicated = coexistence().before; duplicated[key].push({ ...duplicated[key][0] })
    assert.throws(() => assertProbeDisplayPreflight(duplicated), /inventory invalid/)
  }
})

test('preflight requires one boolean main designation agreeing across CG and AppKit', () => {
  for (const [key, main] of [['online', 'main'], ['screens', 'isMain']]) {
    for (const value of [undefined, null, 'true', 1]) {
      const data = coexistence().before; data[key][0][main] = value
      assert.throws(() => assertProbeDisplayPreflight(data), /inventory invalid/)
    }
    for (const value of [true, false]) {
      const data = coexistence().leased; data[key].forEach(d => { d[main] = value })
      assert.throws(() => assertProbeDisplayPreflight(data), /main display ambiguous/)
    }
    const disagree = coexistence().leased; disagree[key].forEach(d => { d[main] = !d[main] })
    assert.throws(() => assertProbeDisplayPreflight(disagree), /main displays disagree/)
  }
})

test('invalid geometry, refresh, or lab classification cannot authorize coexistence', () => {
  for (const [source, fields] of [['online', ['x', 'y', 'width', 'height']],
    ['screens', ['frameX', 'frameY', 'frameWidth', 'frameHeight']]]) {
    for (const key of fields) {
      for (const value of [undefined, null, '0', NaN, Infinity, -Infinity,
        ...(fields.indexOf(key) >= 2 ? [0, -1] : [])]) {
        const data = coexistence().before; data[source][0][key] = value
        assert.throws(() => assertProbeDisplayPreflight(data), /inventory invalid/, `${source}.${key}`)
      }
      const inconsistent = coexistence().leased; inconsistent[source][1][key] += 0.5
      assert.throws(() => assertProbeDisplayPreflight(inconsistent), /geometry disagrees/, `${source}.${key}`)
    }
    const overflow = coexistence().before
    overflow[source][0][fields[0]] = Number.MAX_VALUE
    overflow[source][0][fields[2]] = Number.MAX_VALUE
    assert.throws(() => assertProbeDisplayPreflight(overflow), /inventory invalid/)
  }
  for (const [source, key] of [['online', 'vendor'], ['online', 'model'], ['screens', 'currentRefreshHz']]) {
    for (const value of [undefined, null, '100', -1, NaN, Infinity,
      ...(source === 'online' ? [1.5, 2 ** 32] : [])]) {
      const data = coexistence().before; data[source][0][key] = value
      assert.throws(() => assertProbeDisplayPreflight(data), /inventory invalid/, `${source}.${key}`)
    }
  }
})

test('coexistence still rejects changed or missing originals, a main lease, overlap and extra displays', () => {
  for (const [cg, appKit] of [['x', 'frameX'], ['y', 'frameY'], ['width', 'frameWidth'], ['height', 'frameHeight']]) {
    const data = coexistence()
    data.leased.online[0][cg] += 1
    // Keep both observations internally consistent so preservation, not just
    // CG/AppKit agreement, must catch the original display change.
    data.leased.screens[0][appKit] += cg === 'y' ? -1 : 1
    if (cg === 'height') {
      data.leased.screens[0].frameY = 0
      data.leased.screens[1].frameY += 1
    }
    assert.throws(() => verifyCoexistence(data), /changed configuration/, cg)
  }
  const refresh = coexistence(); refresh.leased.screens[0].currentRefreshHz = 120
  assert.throws(() => verifyCoexistence(refresh), /changed configuration/)
  const missing = coexistence()
  missing.leased.online[0].displayID = 99; missing.leased.screens[0].displayID = 99
  assert.throws(() => verifyCoexistence(missing), /preexisting display 13 disappeared/)
  const main = coexistence()
  main.leased.online = [{ ...main.leased.online[1], main: true, x: 0 }]
  main.leased.screens = [{ ...main.leased.screens[1], isMain: true, frameX: 0, frameY: 0 }]
  main.lease.pointBounds.x = 0; main.lease.pointBounds.y = 0
  assert.throws(() => verifyCoexistence(main), /became the main display/)
  const overlap = coexistence()
  overlap.leased.online[1].x = 1919; overlap.leased.screens[1].frameX = 1919; overlap.lease.pointBounds.x = 1919
  assert.throws(() => verifyCoexistence(overlap), /overlaps display 13/)
  const extra = coexistence()
  extra.leased.online.push({ ...extra.leased.online[1], displayID: 99, x: 4800 })
  extra.leased.screens.push({ ...extra.leased.screens[1], displayID: 99, frameX: 4800 })
  assert.throws(() => verifyCoexistence(extra), /unexpected extra nonlease displays/)
})
