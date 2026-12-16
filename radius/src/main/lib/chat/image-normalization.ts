import type { ChatAttachment } from '@inspector/contracts'
import {
  isProviderImageMimeType,
  type PreparedImageAttachment,
} from '../../../shared/chat/image-helpers.ts'

type SharpFactory = typeof import('sharp')
type SharpImportResult = SharpFactory | { default: SharpFactory }

const PNG_MIME_TYPE = 'image/png'
const SVG_MIME_TYPE = 'image/svg+xml'
const MAX_RASTER_INPUT_BYTES = 50 * 1024 * 1024
const MAX_SVG_SOURCE_CHARS = 64_000
const MAX_IMAGE_EDGE_PX = 2048
const SVG_RASTER_DENSITY = 192
// sharp limitInputPixels is a pixel count, not a byte count.
const SHARP_LIMIT_INPUT_PIXELS = MAX_IMAGE_EDGE_PX * MAX_IMAGE_EDGE_PX

let sharpFactoryPromise: Promise<SharpFactory | null> | null = null

export type ProviderImagePayload = { type: 'image'; data: string; mimeType: string }

export interface NormalizedChatAttachmentForProvider {
  fileName: string
  originalMimeType: string
  image?: PreparedImageAttachment
  sourceText?: string
  sourceTextTruncated?: boolean
}

export interface NormalizedProviderImages {
  images?: ProviderImagePayload[]
  sourceTextParts: string[]
}

interface ParsedImageDataUrl {
  mimeType: string
  base64Data: string
  bytes: Buffer
}

function formatSvgSourcePromptPart({
  fileName,
  sourceText,
  sourceTextTruncated,
}: {
  fileName: string
  sourceText: string
  sourceTextTruncated?: boolean
}): string {
  const truncationNote = sourceTextTruncated
    ? '\n\nNote: this SVG source was truncated before prompting.'
    : ''
  return [
    `Attached SVG source for ${fileName}. A rasterized PNG preview was sent as the visual image input; use this source for exact vector details.${truncationNote}`,
    '<svg_source>',
    sourceText,
    '</svg_source>',
  ].join('\n')
}

export function sourceTextPartForNormalizedImage(
  normalized: Pick<NormalizedChatAttachmentForProvider, 'fileName' | 'sourceText' | 'sourceTextTruncated'>,
): string | null {
  if (!normalized.sourceText) return null
  return formatSvgSourcePromptPart({
    fileName: normalized.fileName,
    sourceText: normalized.sourceText,
    sourceTextTruncated: normalized.sourceTextTruncated,
  })
}

function normalizeImageMimeType(mimeType: string | undefined): string {
  const normalized = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

function parseImageDataUrl(dataUrl: string): ParsedImageDataUrl | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl.trim())
  if (!match) return null

  const mimeType = normalizeImageMimeType(match[1])
  if (!mimeType.startsWith('image/')) return null

  const base64Data = (match[2] ?? '').replace(/\s/g, '')
  if (!base64Data) return null

  const bytes = Buffer.from(base64Data, 'base64')
  if (bytes.length === 0) return null

  return { mimeType, base64Data, bytes }
}

function decodeSvgSource(bytes: Buffer): { sourceText: string; truncated: boolean } | undefined {
  const raw = bytes.toString('utf8').replace(/^\uFEFF/, '').trim()
  if (!raw) return undefined
  if (raw.length <= MAX_SVG_SOURCE_CHARS) {
    return { sourceText: raw, truncated: false }
  }
  return {
    sourceText: `${raw.slice(0, MAX_SVG_SOURCE_CHARS)}\n<!-- SVG source truncated to ${MAX_SVG_SOURCE_CHARS} characters before prompting. -->`,
    truncated: true,
  }
}

async function rasterizeToPng(bytes: Buffer): Promise<Buffer | null> {
  if (bytes.length > MAX_RASTER_INPUT_BYTES) return null

  const sharp = await loadSharp()
  if (!sharp) return null

  try {
    return await sharp(bytes, {
      density: SVG_RASTER_DENSITY,
      limitInputPixels: SHARP_LIMIT_INPUT_PIXELS,
    })
      .resize({
        width: MAX_IMAGE_EDGE_PX,
        height: MAX_IMAGE_EDGE_PX,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer()
  } catch (error) {
    console.warn(
      '[browser-shell] failed to normalize image attachment for provider',
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}

async function loadSharp(): Promise<SharpFactory | null> {
  sharpFactoryPromise ??= import('sharp')
    .then((module): SharpFactory => resolveSharpFactory(module))
    .catch((error) => {
      console.warn(
        '[browser-shell] failed to load sharp image normalizer',
        error instanceof Error ? error.message : String(error),
      )
      return null
    })
  return await sharpFactoryPromise
}

function resolveSharpFactory(module: SharpImportResult): SharpFactory {
  if (hasDefaultSharpFactory(module)) {
    return module.default
  }
  return module
}

function hasDefaultSharpFactory(module: SharpImportResult): module is { default: SharpFactory } {
  return typeof (module as { default?: unknown }).default === 'function'
}

function preparedImage({
  base64Data,
  fileName,
  mimeType,
  originalMimeType,
  sourceText,
  sourceTextTruncated,
}: {
  base64Data: string
  fileName: string
  mimeType: string
  originalMimeType?: string
  sourceText?: string
  sourceTextTruncated?: boolean
}): PreparedImageAttachment {
  return {
    mimeType,
    fileName,
    dataUrl: `data:${mimeType};base64,${base64Data}`,
    base64Data,
    ...(originalMimeType && originalMimeType !== mimeType ? { originalMimeType } : {}),
    ...(sourceText ? { sourceText } : {}),
    ...(sourceTextTruncated ? { sourceTextTruncated } : {}),
  }
}

export async function normalizeChatAttachmentForProvider(
  attachment: ChatAttachment,
): Promise<NormalizedChatAttachmentForProvider | null> {
  const dataUrl = typeof attachment.dataUrl === 'string' ? attachment.dataUrl : ''
  const parsed = parseImageDataUrl(dataUrl)
  if (!parsed) return null

  const originalMimeType = normalizeImageMimeType(attachment.mimeType) || parsed.mimeType
  const fileName = attachment.originalName?.trim() || 'image'
  const svgSource = parsed.mimeType === SVG_MIME_TYPE
    ? decodeSvgSource(parsed.bytes)
    : undefined

  if (isProviderImageMimeType(parsed.mimeType)) {
    return {
      fileName,
      originalMimeType,
      image: preparedImage({
        base64Data: parsed.base64Data,
        fileName,
        mimeType: parsed.mimeType,
        originalMimeType,
        sourceText: svgSource?.sourceText,
        sourceTextTruncated: svgSource?.truncated,
      }),
      ...(svgSource ? {
        sourceText: svgSource.sourceText,
        sourceTextTruncated: svgSource.truncated,
      } : {}),
    }
  }

  const pngBytes = await rasterizeToPng(parsed.bytes)
  if (!pngBytes) {
    return {
      fileName,
      originalMimeType,
      ...(svgSource ? {
        sourceText: svgSource.sourceText,
        sourceTextTruncated: svgSource.truncated,
      } : {}),
    }
  }

  const base64Data = pngBytes.toString('base64')
  return {
    fileName,
    originalMimeType,
    image: preparedImage({
      base64Data,
      fileName,
      mimeType: PNG_MIME_TYPE,
      originalMimeType,
      sourceText: svgSource?.sourceText,
      sourceTextTruncated: svgSource?.truncated,
    }),
    ...(svgSource ? {
      sourceText: svgSource.sourceText,
      sourceTextTruncated: svgSource.truncated,
    } : {}),
  }
}

export async function normalizeProviderImage(
  image: ProviderImagePayload,
): Promise<NormalizedChatAttachmentForProvider | null> {
  const mimeType = normalizeImageMimeType(image.mimeType)
  return await normalizeChatAttachmentForProvider({
    originalName: 'image',
    mimeType,
    dataUrl: `data:${mimeType};base64,${image.data}`,
  })
}

export async function normalizeProviderImages(
  images: ProviderImagePayload[] | undefined,
): Promise<NormalizedProviderImages> {
  if (!images?.length) return { sourceTextParts: [] }
  const normalized = await Promise.all(images.map((image) => normalizeProviderImage(image)))
  const providerImages = normalized
    .map((item): ProviderImagePayload | null => {
      if (!item?.image) return null
      return {
        type: 'image',
        mimeType: item.image.mimeType,
        data: item.image.base64Data,
      }
    })
    .filter((image): image is ProviderImagePayload => Boolean(image))
  const sourceTextParts = normalized
    .map((item) => item ? sourceTextPartForNormalizedImage(item) : null)
    .filter((part): part is string => Boolean(part))
  return {
    ...(providerImages.length > 0 ? { images: providerImages } : {}),
    sourceTextParts,
  }
}
