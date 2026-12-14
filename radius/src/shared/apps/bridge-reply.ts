/** Page-facing rejections are data: contextBridge drops custom fields on native Errors. */
export type AppBridgeRejection = Readonly<{ code: string; message: string }>

// Public contract codes, including the host's state/conflict refinements. Internal
// failures (including INTERNAL_ERROR) must not become renderer diagnostics.
const CONTRACT_CODES = new Set([
  'INVALID_ARGUMENT', 'NOT_FOUND', 'INCOMPATIBLE_API', 'PERMISSION_DENIED',
  'TARGET_EXPIRED', 'CAPABILITY_UNAVAILABLE', 'APP_DISABLED', 'STALE_RELEASE',
  'IDEMPOTENCY_CONFLICT', 'LIMIT_EXCEEDED', 'USER_ACTION_REQUIRED', 'CANCELLED',
  'DEADLINE_EXCEEDED', 'EFFECT_UNKNOWN', 'CONFLICT', 'CORRUPT_STATE',
  'INCOMPATIBLE_STATE', 'INVALID_PATH', 'REVISION_CONFLICT', 'RUNTIME_IN_USE',
  'RUN_CONFLICT', 'STALE_TRIGGER',
])
const MAX_MESSAGE_LENGTH = 1024

export function appBridgeUnavailable(): AppBridgeRejection {
  return Object.freeze({ code: 'CAPABILITY_UNAVAILABLE', message: 'App bridge is unavailable' })
}

// IPC supplies plain data. Do not invoke accessors, coerce values, or forward
// prototypes/extra fields while validating an unexpected reply.
function fields(value: unknown, names: readonly string[]): unknown[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  if (Reflect.ownKeys(value).length !== names.length) return undefined
  const result: unknown[] = []
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return undefined
    result.push(descriptor.value)
  }
  return result
}

export function unwrapAppBridgeReply(reply: unknown): unknown {
  let rejection = appBridgeUnavailable()
  try {
    const success = fields(reply, ['ok', 'value'])
    if (success?.[0] === true) return success[1]
    const failure = fields(reply, ['ok', 'error'])
    const [code, message] = failure?.[0] === false ? fields(failure[1], ['code', 'message']) ?? [] : []
    if (typeof code === 'string' && CONTRACT_CODES.has(code) &&
        typeof message === 'string' && message.length > 0 && message.length <= MAX_MESSAGE_LENGTH) {
      rejection = Object.freeze({ code, message })
    }
  } catch {
    // Reflection on unexpected objects can throw. Never expose that exception.
  }
  throw rejection
}

export function appBridgeDocumentNonce(value: unknown): string {
  try {
    const nonce = fields(value, ['nonce'])?.[0]
    if (typeof nonce === 'string') return nonce
  } catch {
    // A malformed admission reply is not authority to issue another request.
  }
  throw appBridgeUnavailable()
}
