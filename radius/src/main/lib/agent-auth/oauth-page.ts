import { readFileSync } from 'node:fs'
import path from 'node:path'

const INFERENCE_OAUTH_PAGE_TEMPLATE_ASSET_PATH = path.join('auth', 'oauth-page.html')
const INFERENCE_OAUTH_PAGE_CSS_ASSET_PATH = path.join('auth', 'oauth-page.css')
const INFERENCE_OAUTH_FAVICON_ASSET_PATH = path.join('auth', 'logos', 'logomark.png')
const INFERENCE_OAUTH_ROUND_LOGO_ASSET_PATH = path.join('auth', 'logos', 'round-logo-on-white.png')
const INFERENCE_OAUTH_HERO_IMAGE_ASSET_PATH = path.join('auth', 'imagery', 'wildflower-trail-cliffs.jpg')
const INFERENCE_OAUTH_DM_SANS_FONT_ASSET_PATH = path.join('auth', 'fonts', 'dm-sans', 'dm-sans-400.ttf')
const INFERENCE_OAUTH_DM_SANS_BOLD_FONT_ASSET_PATH = path.join('auth', 'fonts', 'dm-sans', 'dm-sans-700.ttf')

const INFERENCE_OAUTH_SOURCE_ASSET_FALLBACKS = new Map<string, string[]>([
  [
    INFERENCE_OAUTH_FAVICON_ASSET_PATH,
    [path.join('packages', 'brand', 'src', 'assets', 'logos', 'logomark.png')],
  ],
  [
    INFERENCE_OAUTH_ROUND_LOGO_ASSET_PATH,
    [path.join('packages', 'brand', 'src', 'assets', 'logos', 'round-logo-on-white.png')],
  ],
  [
    INFERENCE_OAUTH_DM_SANS_FONT_ASSET_PATH,
    [path.join('packages', 'brand', 'src', 'fonts', 'dm-sans', 'dm-sans-400.ttf')],
  ],
  [
    INFERENCE_OAUTH_DM_SANS_BOLD_FONT_ASSET_PATH,
    [path.join('packages', 'brand', 'src', 'fonts', 'dm-sans', 'dm-sans-700.ttf')],
  ],
])

type OAuthPageVariant = 'error' | 'success'

type OAuthPageInput = {
  body: string
  heading: string
  title: string
  variant: OAuthPageVariant
}

function escapeOAuthHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function oAuthAssetPathCandidates(relativePath: string): string[] {
  const electronProcess = process as typeof process & { resourcesPath?: string }
  const assetCandidates = [
    electronProcess.resourcesPath ? path.join(electronProcess.resourcesPath, 'assets', relativePath) : undefined,
    path.join(process.cwd(), 'assets', relativePath),
    path.join(process.cwd(), 'radius', 'assets', relativePath),
  ].filter((candidate): candidate is string => Boolean(candidate))
  const sourceFallbackCandidates = (INFERENCE_OAUTH_SOURCE_ASSET_FALLBACKS.get(relativePath) ?? []).flatMap((sourcePath) => [
    path.join(process.cwd(), sourcePath),
    path.join(process.cwd(), '..', sourcePath),
  ])

  return [...assetCandidates, ...sourceFallbackCandidates]
}

function readOAuthTextAsset(relativePath: string): string {
  for (const candidate of oAuthAssetPathCandidates(relativePath)) {
    try {
      return readFileSync(candidate, 'utf8')
    } catch {
      // Try the next runtime asset location.
    }
  }

  return ''
}

function readOAuthAssetDataUri(relativePath: string, mimeType: string): string {
  for (const candidate of oAuthAssetPathCandidates(relativePath)) {
    try {
      return `data:${mimeType};base64,${readFileSync(candidate).toString('base64')}`
    } catch {
      // Try the next runtime asset location.
    }
  }

  return ''
}

function replaceOAuthTemplateTokens(template: string, tokens: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9]+)\}\}/g, (_match, token: string) => tokens[token] ?? '')
}

function oAuthFontFaceCss(): string {
  const dmSans = readOAuthAssetDataUri(INFERENCE_OAUTH_DM_SANS_FONT_ASSET_PATH, 'font/ttf')
  const dmSansBold = readOAuthAssetDataUri(INFERENCE_OAUTH_DM_SANS_BOLD_FONT_ASSET_PATH, 'font/ttf')
  const rules: string[] = []

  if (dmSans) {
    rules.push(`@font-face {
  font-family: "DM Sans";
  font-style: normal;
  font-weight: 400;
  src: url("${dmSans}") format("truetype");
}`)
  }

  if (dmSansBold) {
    rules.push(`@font-face {
  font-family: "DM Sans";
  font-style: normal;
  font-weight: 700;
  src: url("${dmSansBold}") format("truetype");
}`)
  }

  return rules.join('\n\n')
}

function oAuthPageCss(): string {
  return replaceOAuthTemplateTokens(readOAuthTextAsset(INFERENCE_OAUTH_PAGE_CSS_ASSET_PATH), {})
}

function oAuthFaviconLinkHtml(): string {
  const image = readOAuthAssetDataUri(INFERENCE_OAUTH_FAVICON_ASSET_PATH, 'image/png')
  return image ? `<link rel="icon" type="image/png" href="${image}">` : ''
}

function oAuthHeroImageHtml(): string {
  const image = readOAuthAssetDataUri(INFERENCE_OAUTH_HERO_IMAGE_ASSET_PATH, 'image/jpeg')
  return image ? `<img class="radius-auth-hero-image" src="${image}" alt="">` : ''
}

function oAuthRoundLogoHtml(): string {
  const image = readOAuthAssetDataUri(INFERENCE_OAUTH_ROUND_LOGO_ASSET_PATH, 'image/png')
  return image ? `<img class="radius-auth-round-logo" src="${image}" alt="">` : ''
}

function renderOAuthFallbackPageHtml(input: OAuthPageInput): string {
  const title = escapeOAuthHtml(input.title)
  const heading = escapeOAuthHtml(input.heading)
  const body = escapeOAuthHtml(input.body)

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${heading}</h1>`,
    `<p>${body}</p>`,
    '</main>',
    '</body>',
    '</html>',
  ].join('')
}

export function renderOAuthPageHtml(input: OAuthPageInput): string {
  const template = readOAuthTextAsset(INFERENCE_OAUTH_PAGE_TEMPLATE_ASSET_PATH)
  if (!template) return renderOAuthFallbackPageHtml(input)

  return replaceOAuthTemplateTokens(template, {
    body: escapeOAuthHtml(input.body),
    faviconLink: oAuthFaviconLinkHtml(),
    fontFaceCss: oAuthFontFaceCss(),
    heroImage: oAuthHeroImageHtml(),
    heading: escapeOAuthHtml(input.heading),
    pageCss: oAuthPageCss(),
    roundLogo: oAuthRoundLogoHtml(),
    title: escapeOAuthHtml(input.title),
    variant: input.variant,
  })
}

export function renderOAuthSuccessHtml(): string {
  return renderOAuthPageHtml({
    body: 'Return to Radius to continue.',
    heading: "You're all set.",
    title: "You're all set.",
    variant: 'success',
  })
}

export function renderOAuthErrorHtml(providerName: string, message: string): string {
  return renderOAuthPageHtml({
    body: message,
    heading: `${providerName} sign-in failed`,
    title: `${providerName} sign-in failed`,
    variant: 'error',
  })
}
