// Pure matching for this probe's recorded, terminal display leases. It never
// removes displays or interacts with other applications.
export function unreleasedProbeDisplays(inventory, terminalLeases) {
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new Error('Display inventory is missing; cannot prove probe isolation')
  }
  // WindowServer can renumber duplicate display-name suffixes after a later
  // lease is created. The recorded CGDisplayID remains the lease identity.
  const name = value => typeof value === 'string' ? value.replace(/ \(\d+\)$/, '') : null
  const live = new Map(inventory.map(display => [display.displayID, name(display.name)]))
  return terminalLeases.filter(lease =>
    Number.isInteger(lease.displayID) && name(lease.name) !== null && name(lease.name) === live.get(lease.displayID))
}

export function probeDisplayWasRemoved(inventory, displayID) {
  if (!Array.isArray(inventory) || inventory.length === 0 || !Number.isInteger(displayID)) {
    throw new Error('Missing display teardown evidence')
  }
  return !inventory.some(display => display.displayID === displayID)
}

const fail = reason => { throw new Error(`Probe display isolation unavailable: ${reason}`) }
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff
const validDisplayID = value => uint32(value) && value > 0
const rect = display => ({ x: display.frameX, y: display.frameY,
  width: display.frameWidth, height: display.frameHeight })
const validRect = r => r && [r.x, r.y, r.width, r.height, r.x + r.width, r.y + r.height].every(Number.isFinite)
  && r.width > 0 && r.height > 0

function validateScreens(list, label) {
  if (!Array.isArray(list) || list.length === 0) fail(`${label} inventory missing`)
  const ids = new Set()
  for (const display of list) {
    if (!display || !validDisplayID(display.displayID) || ids.has(display.displayID)
      || typeof display.isMain !== 'boolean' || !validRect(rect(display))
      || !Number.isFinite(display.currentRefreshHz) || display.currentRefreshHz < 0) fail(`${label} inventory invalid`)
    ids.add(display.displayID)
  }
  if (list.filter(d => d.isMain).length !== 1) fail(`${label} main display ambiguous`)
}

// Validate a fresh apps-display-inventory.swift observation without changing it.
// Quartz uses top-left desktop points; AppKit uses bottom-left points. Do not
// equate their y origins or divide global origins by a display's backing scale.
export function assertProbeDisplayInventory(inventory) {
  const online = inventory?.online, screens = inventory?.screens
  validateScreens(screens, 'AppKit')
  if (!Array.isArray(online) || online.length === 0) fail('CG inventory missing')
  const ids = new Set()
  for (const display of online) {
    if (!display || !validDisplayID(display.displayID) || ids.has(display.displayID)
      || typeof display.main !== 'boolean' || !validRect(display)
      || !uint32(display.vendor) || !uint32(display.model)) fail('CG inventory invalid')
    ids.add(display.displayID)
  }
  if (online.filter(d => d.main).length !== 1) fail('CG main display ambiguous')
  if (online.length !== screens.length || screens.some(d => !ids.has(d.displayID))) {
    fail('CG/AppKit inventory inconsistent: missing displays')
  }
  const main = screens.find(d => d.isMain)
  if (online.find(d => d.main).displayID !== main.displayID) fail('CG/AppKit main displays disagree')
  for (const screen of screens) {
    const display = online.find(d => d.displayID === screen.displayID)
    const frame = rect(screen)
    if (frame.x !== display.x || frame.y !== main.frameHeight - display.y - display.height
      || frame.width !== display.width || frame.height !== display.height) {
      fail(`CG/AppKit geometry disagrees for display ${screen.displayID}`)
    }
  }
  return { mainDisplayID: main.displayID, displayCount: screens.length,
    labDisplayCount: online.filter(d => d.vendor === 0x4344 && d.model === 0x101).length }
}

// Existing lab displays belong to their owners, even when one is the sole main
// display. Reserve one slot under the skill's eight-online-lab-display ceiling;
// never remove, replace, or borrow a foreign display to make room for a lease.
export function assertProbeDisplayPreflight(inventory) {
  const evidence = assertProbeDisplayInventory(inventory)
  // WindowServer's headless fallback (vendor 'unkn', model 'virt') disappears
  // when a real virtual display is created. Reject it before leasing: the new
  // display would become main, and teardown creates a different fallback ID.
  // Names and display IDs are not stable identifiers for this condition.
  if (inventory.online.some(d => d.main && d.vendor === 0x756e6b6e && d.model === 0x76697274)) {
    fail('headless fallback is the main display; connect a monitor or use an already-stable display session')
  }
  if (evidence.labDisplayCount >= 8) {
    fail('lab display capacity exhausted: at most 7 existing lab displays may coexist with a new lease')
  }
  return evidence
}

// All rectangles here are NSScreen/AppKit points, not raw framebuffer pixels
// or Quartz coordinates. A newly-created display can replace macOS's headless
// fallback screen. Being the right CGDisplayID is not sufficient isolation.
export function assertProbeDisplayIsolation(before, inventory, lease) {
  validateScreens(before, 'original'); validateScreens(inventory, 'leased')
  if (!lease || !validDisplayID(lease.displayID) || !validRect(lease.pointBounds)) fail('lease identity/bounds missing')
  if (before.some(d => d.displayID === lease.displayID)) fail('lease reuses a preexisting display')
  const target = inventory.find(d => d.displayID === lease.displayID)
  if (!target) fail('leased display is not online')
  if (target.isMain) fail('leased display became the main display')
  for (const previous of before) {
    const current = inventory.find(d => d.displayID === previous.displayID)
    if (!current) fail(`preexisting display ${previous.displayID} disappeared`)
    if (current.isMain !== previous.isMain || current.currentRefreshHz !== previous.currentRefreshHz
      || Object.keys(rect(previous)).some(k => rect(current)[k] !== rect(previous)[k])) {
      fail(`preexisting display ${previous.displayID} changed configuration`)
    }
  }
  const frame = rect(target)
  if (Object.keys(frame).some(k => frame[k] !== lease.pointBounds[k])) fail('lease metadata does not match live AppKit bounds')
  if (!Number.isFinite(lease.refreshHz) || lease.refreshHz < 100 || target.currentRefreshHz !== lease.refreshHz) {
    fail('live leased display does not match the required100Hz-or-higher mode')
  }
  for (const other of inventory.filter(d => d.displayID !== lease.displayID)) {
    const r = rect(other)
    if (frame.x < r.x + r.width && frame.x + frame.width > r.x
      && frame.y < r.y + r.height && frame.y + frame.height > r.y) fail(`leased display overlaps display ${other.displayID}`)
  }
  // Even a non-overlapping extra display is an unowned concurrent change, not
  // part of this lease's isolation evidence.
  if (inventory.length !== before.length + 1) fail('unexpected extra nonlease displays')
  return { displayID: lease.displayID, mainDisplayID: before.find(d => d.isMain).displayID,
    preexistingDisplaysPreserved: before.length, pointBounds: frame, refreshHz: target.currentRefreshHz,
    nonMain: true, noDisplayOverlap: true, scope: 'display configuration only; not input isolation or delivered cadence' }
}
