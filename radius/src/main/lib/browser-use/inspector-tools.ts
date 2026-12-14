import type { BrowserHarnessToolExecutor } from './tool-factory'
import type { ToolDefinition } from './types'

export function createChatInspectorTools(execute: BrowserHarnessToolExecutor): ToolDefinition[] {
  return [{
    name: 'chat_inspector', label: 'Chat attachments',
    description: 'List this chat’s workspace, PR status and attached resources, or attach/detach a resource. Attach PRs created for this task and outputs produced for the user. Do not attach PRs merely cited as references. Detach only removes the association; it never closes a PR or deletes a file/worktree. A worktree attachment does not change the execution directory.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['get', 'attach', 'detach'] },
      kind: { type: 'string', enum: ['pull_request', 'file', 'worktree', 'link'] },
      target: { type: 'string', description: 'Full PR/link URL or absolute file/worktree path, for attach.' },
      label: { type: 'string', description: 'Short descriptive label for an output.' },
      key: { type: 'string', description: 'Exact attachment key from get, for detach.' },
    }, required: ['action'], additionalProperties: false },
    prepareArguments(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected attachment operation.')
      const value = input as Record<string, unknown>
      if (!['get', 'attach', 'detach'].includes(String(value.action))) throw new Error('Invalid attachment action.')
      return value
    },
    execute: async (_id, params, signal) => { signal?.throwIfAborted(); return execute('chat_inspector', params) },
  }]
}
