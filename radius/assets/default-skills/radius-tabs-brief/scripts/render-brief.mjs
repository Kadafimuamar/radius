import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { argv, stdout } from 'node:process'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

const [inputPath, outputDirectory] = argv.slice(2)
if (!inputPath || !outputDirectory) {
  throw new Error('Usage: node render-brief.mjs <content.json> <output-directory>')
}

const skillDirectory = fileURLToPath(new URL('../', import.meta.url))
const bundleAssets = resolve(skillDirectory, '../..')
const sourceBrand = resolve(skillDirectory, '../../../../packages/brand/src')
const brandFiles = [
  ['logomark.png', 'auth/logos/logomark.png', 'assets/logos/logomark.png'],
  ['dm-sans-400.ttf', 'auth/fonts/dm-sans/dm-sans-400.ttf', 'fonts/dm-sans/dm-sans-400.ttf'],
  ['dm-sans-700.ttf', 'auth/fonts/dm-sans/dm-sans-700.ttf', 'fonts/dm-sans/dm-sans-700.ttf'],
  ['dm-mono-400.ttf', 'brand/fonts/dm-mono/dm-mono-400.ttf', 'fonts/dm-mono/dm-mono-400.ttf'],
  ['OFL.txt', 'brand/fonts/OFL.txt', 'fonts/OFL.txt'],
]

async function readBrandFile([name, packagedPath, sourcePath]) {
  for (const path of [join(bundleAssets, packagedPath), join(sourceBrand, sourcePath)]) {
    try {
      return [name, await readFile(path)]
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  throw new Error(`Radius brand asset missing: ${name}. Run this renderer from the bundled skill or source checkout.`)
}

function text(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character])
}

function sourceLink(source) {
  const title = text(source.title)
  if (!source.url) return title
  try {
    const url = new URL(source.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return title
    return `<a href="${text(url.href)}" rel="noreferrer">${title}</a>`
  } catch {
    return title
  }
}

const brief = JSON.parse(await readFile(inputPath, 'utf8'))
const { title, question, summary, findings, openQuestions, sources } = brief
if (![title, question, summary].every(value => typeof value === 'string' && value.trim()) ||
    ![findings, openQuestions, sources].every(Array.isArray)) {
  throw new Error('A brief needs a title, question, summary, findings, openQuestions, and sources.')
}

const findingsMarkup = findings.map(finding => {
  const citations = [...new Set(finding.citations)]
  if (citations.some(id => !Number.isInteger(id) || id < 1 || id > sources.length)) {
    throw new Error(`A citation in "${finding.title}" has no matching source.`)
  }
  const links = citations.map(id => `<a class="citation" href="#source-${id}" aria-label="Source ${id}">${id}</a>`).join(' ')
  return `<article class="finding"><h3>${text(finding.title)}</h3><p>${text(finding.body)} ${links}</p></article>`
}).join('\n')

const sourcesMarkup = sources.map((source, index) =>
  `<li id="source-${index + 1}">${sourceLink(source)}</li>`).join('\n')
const questionsMarkup = openQuestions.map(question => `<li>${text(question)}</li>`).join('\n')

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' file:; img-src 'self' file:; font-src 'self' file:; base-uri 'none'">
  <title>${text(title)}</title>
  <link rel="stylesheet" href="brief.css">
</head>
<body>
  <main>
    <header class="masthead"><img src="brand/logomark.png" width="42" height="42" alt="Radius"><span>Research brief</span></header>
    <header class="intro"><h1>${text(title)}</h1><p>${text(question)}</p></header>
    <section class="summary" aria-labelledby="summary-title">
      <h2 id="summary-title">At a glance</h2><p>${text(summary)}</p>
    </section>
    <div class="details">
      <div>
        ${findings.length ? `<section aria-labelledby="findings-title"><h2 id="findings-title">Findings</h2>${findingsMarkup}</section>` : ''}
        ${openQuestions.length ? `<section class="open-questions" aria-labelledby="questions-title"><h2 id="questions-title">Open questions</h2><ul>${questionsMarkup}</ul></section>` : ''}
      </div>
      ${sources.length ? `<nav aria-labelledby="sources-title"><h2 id="sources-title">Sources</h2><ol>${sourcesMarkup}</ol></nav>` : ''}
    </div>
  </main>
</body>
</html>
`

const brand = await Promise.all(brandFiles.map(readBrandFile))
const output = resolve(outputDirectory)
await mkdir(join(output, 'brand'), { recursive: true })
await Promise.all([
  copyFile(join(skillDirectory, 'references/brief.css'), join(output, 'brief.css')),
  ...brand.map(([name, bytes]) => writeFile(join(output, 'brand', name), bytes)),
])
const htmlPath = join(output, 'index.html')
await writeFile(htmlPath, html)
stdout.write(`${pathToFileURL(htmlPath).href}\n`)
