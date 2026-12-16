import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { InferenceProviderId } from '@shared/agent-auth/inference-providers'

type CatalogModel = { id: string; contextWindow?: number; maxTokens?: number; name?: string }

const require = createRequire(import.meta.url)
/** Existing synchronous configuration readers need catalog metadata only for
 * mapped deployments. Merely importing auth/config must not evaluate the SDK.
 * This is the installed provider's catalog, never a copied model table. */
export function getCatalogModel(provider: InferenceProviderId, modelId: string): CatalogModel | undefined {
  // The package intentionally exposes this data-only entry under its import
  // condition. Resolve that public export; do not guess its dist layout.
  const catalog = require(fileURLToPath(import.meta.resolve('@earendil-works/pi-ai/models'))) as typeof import('@earendil-works/pi-ai/models')
  return (catalog.getModels(provider as never) as CatalogModel[]).find(model => model.id === modelId)
}
