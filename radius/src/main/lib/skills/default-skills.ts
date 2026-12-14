import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEEDED_RADIUS_SKILL_IDS = ['radius-browser-harness', 'captcha-solver'] as const
const BROWSER_HARNESS_SITE_SKILL_IDS = ['github', 'figma', 'linear'] as const
export const BUNDLED_RADIUS_PRODUCT_SKILL_IDS = [
  'radius-introduction',
  'radius-cli',
  'radius-personal-website',
  'radius-project-settings',
  'radius-tabs-brief',
  'radius-workspace-setup',
] as const
const DEFAULT_RADIUS_SKILL_IDS = [
  ...SEEDED_RADIUS_SKILL_IDS,
  ...BROWSER_HARNESS_SITE_SKILL_IDS,
  ...BUNDLED_RADIUS_PRODUCT_SKILL_IDS,
] as const
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

export function isBrowserHarnessSiteSkillId(skillId: string): boolean {
  return (BROWSER_HARNESS_SITE_SKILL_IDS as readonly string[]).includes(skillId)
}

export function isBundledFallbackSkillId(skillId: string): boolean {
  return isBrowserHarnessSiteSkillId(skillId)
    || (BUNDLED_RADIUS_PRODUCT_SKILL_IDS as readonly string[]).includes(skillId)
}

function uniquePaths(paths: string[]): string[] {
  return Array.from(new Set(paths.map((item) => resolve(item))))
}

function getDefaultSkillsRootCandidates(): string[] {
  const roots: string[] = []
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath

  if (resourcesPath?.trim()) {
    roots.push(join(resourcesPath, 'assets', 'default-skills'))
  }

  roots.push(join(process.cwd(), 'assets', 'default-skills'))
  roots.push(join(process.cwd(), 'radius', 'assets', 'default-skills'))

  let current = MODULE_DIR
  for (let i = 0; i < 8; i += 1) {
    roots.push(join(current, 'assets', 'default-skills'))
    roots.push(join(current, 'radius', 'assets', 'default-skills'))
    const parent = join(current, '..')
    const resolvedParent = resolve(parent)
    if (resolvedParent === resolve(current)) break
    current = resolvedParent
  }

  return uniquePaths(roots)
}

export function getDefaultSkillRoots(): string[] {
  return getDefaultSkillsRootCandidates().filter((skillsDir) => existsSync(skillsDir))
}

export function getDefaultSkillPaths(): string[] {
  const paths: string[] = []
  for (const root of getDefaultSkillsRootCandidates()) {
    for (const skillId of DEFAULT_RADIUS_SKILL_IDS) {
      const skillPath = join(root, skillId, 'SKILL.md')
      if (existsSync(skillPath)) paths.push(skillPath)
    }
  }
  return uniquePaths(paths)
}

// Records the SKILL.md content hash a seed wrote, so a later seed pass can tell a
// stale Radius-managed copy (safe to refresh) from a user-modified one (left alone).
const SEED_HASH_FILENAME = '.radius-seed-hash'

function contentHash(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function readFileHash(path: string): Promise<string | null> {
  try {
    return contentHash(await readFile(path))
  } catch {
    return null
  }
}

export async function seedBundledDefaultSkills(radiusSkillsDir: string): Promise<void> {
  await mkdir(radiusSkillsDir, { recursive: true })
  for (const sourceSkillPath of getDefaultSkillPaths()) {
    const sourceSkillDir = dirname(sourceSkillPath)
    const skillId = sourceSkillDir.split(/[\\/]/).pop()
    if (!skillId) continue
    if (!(SEEDED_RADIUS_SKILL_IDS as readonly string[]).includes(skillId)) continue

    const destinationSkillDir = join(radiusSkillsDir, skillId)
    const destinationSkillPath = join(destinationSkillDir, 'SKILL.md')
    const seedHashPath = join(destinationSkillDir, SEED_HASH_FILENAME)

    const bundledHash = await readFileHash(sourceSkillPath)
    if (!bundledHash) continue

    if (existsSync(destinationSkillPath)) {
      const seededHash = await readFileHash(destinationSkillPath)
      if (seededHash === bundledHash) {
        // Up to date; make sure the marker exists so future passes can classify edits.
        if (!existsSync(seedHashPath)) await writeFile(seedHashPath, bundledHash).catch(() => {})
        continue
      }
      const recordedSeedHash = existsSync(seedHashPath)
        ? (await readFile(seedHashPath, 'utf8').catch(() => '')).trim()
        : null
      if (recordedSeedHash && recordedSeedHash !== seededHash) {
        // The user changed their copy since we seeded it; never clobber their edits.
        continue
      }
      // Stale Radius-managed copy: either it still matches what we seeded, or it predates
      // the marker (legacy seed). These are hidden system skills, so refresh them.
    }

    try {
      await cp(sourceSkillDir, destinationSkillDir, {
        recursive: true,
        force: true,
      })
      await writeFile(seedHashPath, bundledHash)
    } catch (error) {
      if (!existsSync(destinationSkillPath)) {
        console.warn(`[skills-service] failed to seed bundled Radius skill ${skillId}:`, error)
      }
    }
  }
}
