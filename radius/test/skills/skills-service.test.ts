import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  getDefaultSkillPaths,
  getSkill,
  invalidateSkillsCache,
  loadEnabledSkillPaths,
  loadEnabledSkills,
  loadRadiusProductSkillRuntimeContext,
  resolveSkillMentionPaths,
  stripSkillFrontmatter,
} from '../../src/main/lib/skills/skills-service.ts'
import { parseSkillFrontmatter } from '../../src/main/lib/skills/skill-frontmatter.ts'

async function withTempSkills(fn: (paths: {
  root: string
  radiusBrowserHome: string
  radiusSkillsDir: string
  skillsStatePath: string
  codexSkillsDir: string
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'browser-shell-skills-'))
  const radiusBrowserHome = join(root, '.radius-browser')
  const radiusSkillsDir = join(radiusBrowserHome, 'skills')
  const skillsStatePath = join(radiusBrowserHome, 'state', 'skills-state.json')
  const codexSkillsDir = join(root, '.codex', 'skills')
  const prevRadiusBrowserHome = process.env.RADIUS_HOME
  const prevRadiusSkills = process.env.BROWSER_SHELL_RADIUS_SKILLS_DIR
  const prevCodexSkills = process.env.BROWSER_SHELL_CODEX_SKILLS_DIR
  process.env.RADIUS_HOME = radiusBrowserHome
  delete process.env.BROWSER_SHELL_RADIUS_SKILLS_DIR
  process.env.BROWSER_SHELL_CODEX_SKILLS_DIR = codexSkillsDir
  try {
    await fn({ root, radiusBrowserHome, radiusSkillsDir, skillsStatePath, codexSkillsDir })
  } finally {
    if (prevRadiusBrowserHome === undefined) delete process.env.RADIUS_HOME
    else process.env.RADIUS_HOME = prevRadiusBrowserHome
    if (prevRadiusSkills === undefined) delete process.env.BROWSER_SHELL_RADIUS_SKILLS_DIR
    else process.env.BROWSER_SHELL_RADIUS_SKILLS_DIR = prevRadiusSkills
    if (prevCodexSkills === undefined) delete process.env.BROWSER_SHELL_CODEX_SKILLS_DIR
    else process.env.BROWSER_SHELL_CODEX_SKILLS_DIR = prevCodexSkills
    invalidateSkillsCache()
    await rm(root, { recursive: true, force: true })
  }
}

const DEFAULT_VISIBLE_SKILL_IDS = new Set([
  'captcha-solver',
  'figma',
  'github',
  'linear',
  'radius-cli',
  'radius-introduction',
  'radius-personal-website',
  'radius-project-settings',
  'radius-tabs-brief',
  'radius-workspace-setup',
])

function nonDefaultSkillIds(
  skills: ReadonlyArray<{ id: string }> | undefined,
): string[] {
  return (skills ?? [])
    .map((skill) => skill.id)
    .filter((id) => !DEFAULT_VISIBLE_SKILL_IDS.has(id))
}

async function writeSkillInSkillsDir(
  skillsDir: string,
  id: string,
  body = 'Use this skill.',
  description = `${id} description`,
): Promise<void> {
  const skillDir = join(skillsDir, id)
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), [
    '---',
    `name: ${id}`,
    `description: ${description}`,
    'author: Radius',
    '---',
    body,
    '',
  ].join('\n'), 'utf8')
}

function findDefaultSkillPath(id: string): string {
  const skillPath = getDefaultSkillPaths().find((path) =>
    path.endsWith(join('assets', 'default-skills', id, 'SKILL.md'))
  )
  assert.ok(skillPath, `expected bundled ${id} skill`)
  return skillPath
}

async function writeBundledSkillCopyInSkillsDir(skillsDir: string, id: string): Promise<void> {
  const source = findDefaultSkillPath(id)
  const destinationDir = join(skillsDir, id)
  await mkdir(destinationDir, { recursive: true })
  await writeFile(join(destinationDir, 'SKILL.md'), await readFile(source, 'utf8'), 'utf8')
}

test('browser-shell skills service loads enabled skill metadata', async () => {
  await withTempSkills(async ({ codexSkillsDir }) => {
    await writeSkillInSkillsDir(codexSkillsDir, 'web-design')

    const result = await loadEnabledSkills()

    assert.equal(result.success, true)
    assert.deepEqual(nonDefaultSkillIds(result.skills), ['web-design'])
    assert.equal(
      result.skills?.find((skill: { id: string }) => skill.id === 'web-design')?.description,
      'web-design description',
    )
  })
})

test('browser-shell skills service loads Radius and Codex skills and prefers Radius duplicates', async () => {
  await withTempSkills(async ({ radiusSkillsDir, codexSkillsDir }) => {
    await writeSkillInSkillsDir(radiusSkillsDir, 'radius-skill')
    await writeSkillInSkillsDir(codexSkillsDir, 'codex-skill')
    await writeSkillInSkillsDir(codexSkillsDir, 'shared-skill', 'Codex duplicate.', 'codex duplicate description')
    await writeSkillInSkillsDir(radiusSkillsDir, 'shared-skill', 'Radius duplicate.', 'radius duplicate description')

    const result = await loadEnabledSkills()

    assert.equal(result.success, true)
    assert.deepEqual(
      nonDefaultSkillIds(result.skills),
      ['codex-skill', 'radius-skill', 'shared-skill'],
    )
    assert.equal(
      result.skills?.find((skill: { id: string }) => skill.id === 'shared-skill')?.description,
      'radius duplicate description',
    )
    const full = await getSkill('shared-skill')
    assert.equal(full.success, true)
    assert.match(full.content ?? '', /Radius duplicate\./)
  })
})

test('browser-shell skills service ignores legacy Inspector skills', async () => {
  await withTempSkills(async ({ root }) => {
    await writeSkillInSkillsDir(join(root, '.inspector', 'skills'), 'legacy-inspector-skill')

    const result = await loadEnabledSkills()

    assert.equal(result.success, true)
    assert.equal(result.skills?.some((skill: { id: string }) => skill.id === 'legacy-inspector-skill'), false)
  })
})

test('browser-shell skills service caches the resolved registry until invalidated', async () => {
  await withTempSkills(async ({ codexSkillsDir }) => {
    await writeSkillInSkillsDir(codexSkillsDir, 'first-skill')

    const initial = await loadEnabledSkills()
    assert.deepEqual(nonDefaultSkillIds(initial.skills), ['first-skill'])

    await writeSkillInSkillsDir(codexSkillsDir, 'second-skill')
    const cached = await loadEnabledSkills()
    assert.deepEqual(nonDefaultSkillIds(cached.skills), ['first-skill'])

    invalidateSkillsCache()
    const refreshed = await loadEnabledSkills()
    assert.deepEqual(
      nonDefaultSkillIds(refreshed.skills),
      ['first-skill', 'second-skill'],
    )
  })
})

test('browser-shell skills service hides disabled skills', async () => {
  await withTempSkills(async ({ codexSkillsDir, skillsStatePath }) => {
    await writeSkillInSkillsDir(codexSkillsDir, 'enabled-skill')
    await writeSkillInSkillsDir(codexSkillsDir, 'disabled-skill')
    await mkdir(dirname(skillsStatePath), { recursive: true })
    await writeFile(skillsStatePath, JSON.stringify({
      enabled: { 'disabled-skill': false, github: false },
    }), 'utf8')

    const result = await loadEnabledSkills()

    assert.equal(result.success, true)
    assert.deepEqual(nonDefaultSkillIds(result.skills), ['enabled-skill'])
    assert.equal(result.skills?.some((skill: { id: string }) => skill.id === 'github'), false)
  })
})

test('browser-shell skills service keeps system skills loadable when disabled in state', async () => {
  await withTempSkills(async ({ skillsStatePath }) => {
    await mkdir(dirname(skillsStatePath), { recursive: true })
    await writeFile(skillsStatePath, JSON.stringify({
      enabled: { 'radius-browser-harness': false },
    }), 'utf8')

    const harness = await getSkill('radius-browser-harness')
    const result = await loadEnabledSkills()

    assert.equal(harness.success, true)
    assert.equal(harness.skill?.enabled, true)
    assert.equal(harness.skill?.system, true)
    assert.equal(result.skills?.some((skill: { id: string }) => skill.id === 'radius-browser-harness'), false)
  })
})

test('browser-shell skill frontmatter closes block lists before skillport metadata', () => {
  const parsed = parseSkillFrontmatter([
    '---',
    'name: demo',
    'description: demo skill',
    'toolsets:',
    '  - browser-harness',
    '  skillport:',
    '    hidden: true',
    '    tools:',
    '      - should-not-be-toolset',
    '---',
    'Body.',
  ].join('\n'))

  assert.deepEqual(parsed?.toolsets, ['browser-harness'])
  assert.equal(parsed?.hidden, true)
})

test('browser-shell skills service exposes enabled SKILL.md paths for Pi', async () => {
  await withTempSkills(async ({ radiusSkillsDir, codexSkillsDir, skillsStatePath }) => {
    await writeSkillInSkillsDir(codexSkillsDir, 'codex-skill')
    await writeSkillInSkillsDir(codexSkillsDir, 'disabled-skill')
    await mkdir(dirname(skillsStatePath), { recursive: true })
    await writeFile(skillsStatePath, JSON.stringify({
      enabled: { 'disabled-skill': false },
    }), 'utf8')

    const paths = await loadEnabledSkillPaths()
    const defaultPaths = getDefaultSkillPaths()
    const captchaSkillPath = paths.find((path) =>
      path === join(radiusSkillsDir, 'captcha-solver', 'SKILL.md')
    )
    const bundledSiteSkillPaths = defaultPaths.filter((path) =>
      path.endsWith(join('assets', 'default-skills', 'figma', 'SKILL.md')) ||
      path.endsWith(join('assets', 'default-skills', 'github', 'SKILL.md')) ||
      path.endsWith(join('assets', 'default-skills', 'linear', 'SKILL.md'))
    )
    const bundledProductSkillPaths = defaultPaths.filter((path) =>
      path.endsWith(join('assets', 'default-skills', 'radius-cli', 'SKILL.md')) ||
      path.endsWith(join('assets', 'default-skills', 'radius-introduction', 'SKILL.md')) ||
      path.endsWith(join('assets', 'default-skills', 'radius-project-settings', 'SKILL.md'))
    )

    assert.ok(paths.includes(join(codexSkillsDir, 'codex-skill', 'SKILL.md')))
    assert.ok(captchaSkillPath)
    assert.equal(paths.filter((path) => path === captchaSkillPath).length, 1)
    assert.ok(bundledSiteSkillPaths.length >= 3)
    for (const siteSkillPath of bundledSiteSkillPaths) {
      assert.equal(paths.includes(siteSkillPath), false)
    }
    assert.equal(bundledProductSkillPaths.length, 3)
    for (const productSkillPath of bundledProductSkillPaths) {
      assert.equal(paths.includes(productSkillPath), true)
    }
    assert.equal(paths.some((path) => path.includes('radius-browser-harness')), false)
  })
})

test('browser-shell skills service preserves custom skills named like browser site skills', async () => {
  await withTempSkills(async ({ radiusSkillsDir, codexSkillsDir }) => {
    await writeSkillInSkillsDir(radiusSkillsDir, 'github', 'Custom Radius GitHub skill.', 'custom Radius GitHub description')
    await writeSkillInSkillsDir(codexSkillsDir, 'figma', 'Custom Codex Figma skill.', 'custom Codex Figma description')

    const result = await loadEnabledSkills()
    const paths = await loadEnabledSkillPaths()
    const github = await getSkill('github')
    const figma = await getSkill('figma')

    assert.equal(result.success, true)
    assert.equal(result.skills?.find((skill: { id: string }) => skill.id === 'github')?.description, 'custom Radius GitHub description')
    assert.equal(result.skills?.find((skill: { id: string }) => skill.id === 'figma')?.description, 'custom Codex Figma description')
    assert.equal(result.skills?.find((skill: { id: string }) => skill.id === 'linear')?.source, 'radius-bundled')
    assert.equal(github.success, true)
    assert.equal(github.skill?.source, 'radius-user')
    assert.match(github.content ?? '', /Custom Radius GitHub skill\./)
    assert.equal(figma.success, true)
    assert.equal(figma.skill?.source, 'codex')
    assert.match(figma.content ?? '', /Custom Codex Figma skill\./)
    assert.ok(paths.includes(join(radiusSkillsDir, 'github', 'SKILL.md')))
    assert.ok(paths.includes(join(codexSkillsDir, 'figma', 'SKILL.md')))
  })
})

test('browser-shell skills service preserves no-author custom site skill ids', async () => {
  await withTempSkills(async ({ radiusSkillsDir }) => {
    const githubSkillDir = join(radiusSkillsDir, 'github')
    await mkdir(githubSkillDir, { recursive: true })
    await writeFile(join(githubSkillDir, 'SKILL.md'), [
      '---',
      'name: github',
      'description: Custom no-author GitHub skill.',
      '---',
      '',
      '# GitHub',
      '',
      'Pick the right channel for my custom workflow.',
      'Use GH_HOST=<hostname> for my private deployment.',
      '',
    ].join('\n'), 'utf8')

    const result = await loadEnabledSkills()
    const github = await getSkill('github')

    assert.equal(result.success, true)
    assert.equal(result.skills?.find((skill: { id: string }) => skill.id === 'github')?.description, 'Custom no-author GitHub skill.')
    assert.equal(github.success, true)
    assert.equal(github.skill?.source, 'radius-user')
    assert.match(github.content ?? '', /Custom no-author GitHub skill\./)
  })
})

test('browser-shell skills service exposes the bundled captcha solver skill for Pi', async () => {
  await withTempSkills(async () => {
    const defaultPaths = getDefaultSkillPaths()
    const captchaSkillPath = defaultPaths.find((path) =>
      path.endsWith(join('assets', 'default-skills', 'captcha-solver', 'SKILL.md'))
    )

    assert.ok(captchaSkillPath)
    const content = await readFile(captchaSkillPath, 'utf8')
    assert.match(content, /name: captcha-solver/)
    assert.match(content, /Use the `captcha` global in REPL/)
    assert.match(content, /verify you are human/)
  })
})

test('browser-shell skills service keeps bundled figma site skill available for the browser resolver', async () => {
  await withTempSkills(async () => {
    const defaultPaths = getDefaultSkillPaths()
    const figmaSkillPath = defaultPaths.find((path) =>
      path.endsWith(join('assets', 'default-skills', 'figma', 'SKILL.md'))
    )

    assert.ok(figmaSkillPath)
    const content = await readFile(figmaSkillPath, 'utf8')
    assert.match(content, /name: figma/)
    assert.match(content, /figmaApi/)
    assert.match(content, /multiplayer WebSocket/)

    // The skill is a router that defers detail to references (progressive disclosure).
    const refDir = join(figmaSkillPath.replace(/SKILL\.md$/, ''), 'references')
    for (const ref of ['cookie-endpoints.md', 'dev-mode-read.md', 'design-to-code.md', 'writes.md']) {
      assert.match(content, new RegExp(`references/${ref.replace('.', '\\.')}`))
      await readFile(join(refDir, ref), 'utf8') // throws if the referenced file is missing
    }
  })
})

test('browser-shell skills service keeps bundled github site skill available for the browser resolver', async () => {
  await withTempSkills(async () => {
    const defaultPaths = getDefaultSkillPaths()
    const githubSkillPath = defaultPaths.find((path) =>
      path.endsWith(join('assets', 'default-skills', 'github', 'SKILL.md'))
    )

    assert.ok(githubSkillPath)
    const content = await readFile(githubSkillPath, 'utf8')
    assert.match(content, /name: github/)
    assert.match(content, /gh pr diff/)
    assert.match(content, /references\/url-cookbook\.md/)
    assert.match(content, /Never run `gh auth token`/)

    const githubSkillDir = dirname(githubSkillPath)
    const prReviewReference = await readFile(
      join(githubSkillDir, 'references', 'pr-review.md'),
      'utf8',
    )
    const actionsDebuggingReference = await readFile(
      join(githubSkillDir, 'references', 'actions-debugging.md'),
      'utf8',
    )
    const urlCookbookReference = await readFile(
      join(githubSkillDir, 'references', 'url-cookbook.md'),
      'utf8',
    )

    assert.match(prReviewReference, /Reviewing a Pull Request/)
    assert.match(actionsDebuggingReference, /Debugging GitHub Actions/)
    assert.match(urlCookbookReference, /GitHub URL Cookbook/)
  })
})

test('browser-shell skills service exposes bundled browser site skills to slash suggestions', async () => {
  await withTempSkills(async () => {
    const result = await loadEnabledSkills()
    const paths = await loadEnabledSkillPaths()
    const figma = await getSkill('figma')
    const github = await getSkill('github')
    const linear = await getSkill('linear')

    assert.equal(result.success, true)
    for (const id of ['figma', 'github', 'linear']) {
      const skill = result.skills?.find((item: { id: string }) => item.id === id)
      assert.equal(skill?.source, 'radius-bundled')
      assert.equal(skill?.readOnly, true)
    }

    assert.equal(figma.success, true)
    assert.match(figma.content ?? '', /# Figma/)
    assert.equal(github.success, true)
    assert.match(github.content ?? '', /# GitHub/)
    assert.equal(linear.success, true)
    assert.match(linear.content ?? '', /# Linear/)

    assert.equal(paths.some((path) => path.endsWith(join('default-skills', 'figma', 'SKILL.md'))), false)
    assert.equal(paths.some((path) => path.endsWith(join('default-skills', 'github', 'SKILL.md'))), false)
    assert.equal(paths.some((path) => path.endsWith(join('default-skills', 'linear', 'SKILL.md'))), false)
  })
})

test('browser-shell skills service exposes bundled Radius product skills as read-only defaults', async () => {
  await withTempSkills(async ({ radiusSkillsDir }) => {
    const result = await loadEnabledSkills()
    const paths = await loadEnabledSkillPaths()
    const runtimeContext = await loadRadiusProductSkillRuntimeContext()

    assert.equal(result.success, true)
    for (const id of ['radius-introduction', 'radius-cli', 'radius-personal-website', 'radius-project-settings', 'radius-tabs-brief', 'radius-workspace-setup']) {
      const skill = result.skills?.find((item: { id: string }) => item.id === id)
      assert.equal(skill?.source, 'radius-bundled')
      assert.equal(skill?.readOnly, true)
      assert.equal(skill?.enabled, true)
      assert.equal(paths.includes(join(skill?.path ?? '', 'SKILL.md')), true)
      assert.equal(runtimeContext.skillPaths.includes(join(skill?.path ?? '', 'SKILL.md')), true)
      assert.equal(runtimeContext.claudePluginPaths.includes(skill?.path ?? ''), true)
      const pluginManifest = JSON.parse(await readFile(
        join(skill?.path ?? '', '.claude-plugin', 'plugin.json'),
        'utf8',
      )) as { name?: string; skills?: string[] }
      assert.equal(pluginManifest.name, id)
      assert.deepEqual(pluginManifest.skills, ['./'])
      await assert.rejects(readFile(join(radiusSkillsDir, id, 'SKILL.md'), 'utf8'))
    }

    const introduction = await getSkill('radius-introduction')
    assert.equal(introduction.success, true)
    assert.match(introduction.content ?? '', /"What is this\?"/)
    assert.match(introduction.content ?? '', /"What can you do\?"/)
    assert.match(introduction.content ?? '', /"What can you do here\?"/)
    assert.match(introduction.content ?? '', /Would you like me to show you a quick Radius CLI demo in this window\?/)
    assert.match(introduction.content ?? '', /Radius CLI Demo/)
    assert.match(introduction.content ?? '', /\[Radius cookbook\]\(https:\/\/radiusbrowser\.com\/docs\/cookbook\)/)
    assert.match(introduction.content ?? '', /\[Quickstart guide\]\(https:\/\/radiusbrowser\.com\/docs\/quickstart\)/)
    assert.match(introduction.content ?? '', /\[Project setup guide\]\(https:\/\/radiusbrowser\.com\/docs\/project-settings\/setup-scripts\)/)
    assert.match(introduction.content ?? '', /\[founders@radius\.computer\]\(mailto:founders@radius\.computer\)/)
    assert.match(introduction.content ?? '', /--background/)
    assert.match(introduction.content ?? '', /RADIUS_GROUP_ID=/)
  })
})

test('browser-shell skills service lets user skills shadow bundled Radius product skills', async () => {
  await withTempSkills(async ({ codexSkillsDir }) => {
    await writeSkillInSkillsDir(
      codexSkillsDir,
      'radius-cli',
      'Use the custom Radius CLI workflow.',
      'Custom Radius CLI instructions.',
    )

    const listed = await loadEnabledSkills()
    const resolved = await getSkill('radius-cli')
    const runtimeContext = await loadRadiusProductSkillRuntimeContext()

    assert.equal(listed.success, true)
    assert.equal(listed.skills?.find((skill) => skill.id === 'radius-cli')?.source, 'codex')
    assert.equal(resolved.success, true)
    assert.equal(resolved.skill?.source, 'codex')
    assert.match(resolved.content ?? '', /Use the custom Radius CLI workflow\./)
    assert.equal(
      runtimeContext.skillPaths.includes(join(codexSkillsDir, 'radius-cli', 'SKILL.md')),
      true,
    )
    assert.equal(
      runtimeContext.claudePluginPaths.some((path) => path.endsWith(join('radius-cli'))),
      false,
    )
  })
})

test('browser-shell skills service resolves selected skill ids to trusted bundled paths', async () => {
  await withTempSkills(async ({ skillsStatePath }) => {
    const resolved = await resolveSkillMentionPaths([
      { kind: 'skill', path: '/tmp/untrusted/SKILL.md', commandId: 'radius-cli', label: 'Radius CLI' },
      { kind: 'skill', path: 'skill', commandId: 'radius-personal-website' },
      { kind: 'skill', path: 'skill', commandId: 'radius-tabs-brief' },
      { kind: 'skill', path: 'skill', commandId: 'radius-workspace-setup' },
      { kind: 'file', path: '/workspace/README.md', label: 'README.md' },
    ])

    const bundledPath = findDefaultSkillPath('radius-cli')
    assert.deepEqual(resolved, [
      { kind: 'skill', path: bundledPath, commandId: 'radius-cli', label: 'Radius CLI' },
      { kind: 'skill', path: findDefaultSkillPath('radius-personal-website'), commandId: 'radius-personal-website' },
      { kind: 'skill', path: findDefaultSkillPath('radius-tabs-brief'), commandId: 'radius-tabs-brief' },
      { kind: 'skill', path: findDefaultSkillPath('radius-workspace-setup'), commandId: 'radius-workspace-setup' },
      { kind: 'file', path: '/workspace/README.md', label: 'README.md' },
    ])

    await mkdir(dirname(skillsStatePath), { recursive: true })
    await writeFile(skillsStatePath, JSON.stringify({ enabled: { 'radius-cli': false } }), 'utf8')
    invalidateSkillsCache()
    await assert.rejects(
      resolveSkillMentionPaths([{ kind: 'skill', path: 'skill', commandId: 'radius-cli' }]),
      /Selected skill is unavailable or disabled: radius-cli/,
    )
    const runtimeContext = await loadRadiusProductSkillRuntimeContext()
    assert.equal(
      runtimeContext.skillPaths.some((path) => path.endsWith(join('radius-cli', 'SKILL.md'))),
      false,
    )
    assert.equal(
      runtimeContext.claudePluginPaths.some((path) => path.endsWith(join('radius-cli'))),
      false,
    )
  })
})

test('browser-shell skills service keeps bundled linear site skill available for the browser resolver', async () => {
  await withTempSkills(async () => {
    const defaultPaths = getDefaultSkillPaths()
    const linearSkillPath = defaultPaths.find((path) =>
      path.endsWith(join('assets', 'default-skills', 'linear', 'SKILL.md'))
    )

    assert.ok(linearSkillPath)
    const content = await readFile(linearSkillPath, 'utf8')
    assert.match(content, /name: linear/)
    assert.match(content, /Linear is \*\*local-first\*\*/)
    assert.match(content, /IndexedDB/)
  })
})

test('browser-shell skills service seeds bundled Radius skills into the central Radius registry', async () => {
  await withTempSkills(async ({ radiusSkillsDir, codexSkillsDir }) => {
    await writeBundledSkillCopyInSkillsDir(radiusSkillsDir, 'figma')
    await writeBundledSkillCopyInSkillsDir(radiusSkillsDir, 'github')
    await writeSkillInSkillsDir(codexSkillsDir, 'github', 'Custom Codex GitHub skill.', 'custom Codex GitHub description')

    const result = await loadEnabledSkills()

    assert.equal(result.success, true)
    assert.deepEqual(
      result.skills?.map((skill: { id: string }) => skill.id),
      [
        'captcha-solver',
        'figma',
        'github',
        'linear',
        'radius-cli',
        'radius-introduction',
        'radius-personal-website',
        'radius-project-settings',
        'radius-tabs-brief',
        'radius-workspace-setup',
      ],
    )

    assert.match(await readFile(join(radiusSkillsDir, 'figma', 'SKILL.md'), 'utf8'), /name: figma/)
    assert.match(await readFile(join(radiusSkillsDir, 'github', 'SKILL.md'), 'utf8'), /name: github/)

    const figma = await getSkill('figma')
    const github = await getSkill('github')
    const linear = await getSkill('linear')
    assert.equal(figma.success, true)
    assert.equal(figma.skill?.source, 'radius-bundled')
    assert.equal(github.success, true)
    assert.equal(github.skill?.source, 'codex')
    assert.match(github.content ?? '', /Custom Codex GitHub skill\./)
    assert.equal(linear.success, true)
    assert.equal(linear.skill?.source, 'radius-bundled')

    const harness = await getSkill('radius-browser-harness')
    assert.equal(harness.success, true)
    assert.equal(harness.skill?.hidden, true)
    assert.equal(harness.skill?.system, true)
    assert.deepEqual(harness.skill?.toolsets, ['browser-harness'])
    assert.deepEqual(harness.skill?.tools, [
      'browser_observe',
      'browser_navigate',
      'browser_tabs',
      'browser_claim_tab',
      'browser_run',
      'browser_save_skill',
      'web_search',
      'done',
      'figma_copy_svg',
    ])
    assert.match(stripSkillFrontmatter(harness.content ?? ''), /^## Browser Harness/)
    assert.equal(result.skills?.some((skill: { id: string }) => skill.id === 'radius-browser-harness'), false)
  })
})

test('browser-shell skills service returns full content for a skill', async () => {
  await withTempSkills(async ({ codexSkillsDir }) => {
    await writeSkillInSkillsDir(codexSkillsDir, 'full-skill', 'Full skill instructions.')

    const result = await getSkill('full-skill')

    assert.equal(result.success, true)
    assert.match(result.content ?? '', /Full skill instructions\./)
    assert.equal(result.skill?.author, 'Radius')
  })
})
