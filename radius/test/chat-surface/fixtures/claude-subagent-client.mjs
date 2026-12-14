/** Serialized into this test's owned packaged main process. This replaces only
 * the downstream SDK client/history boundary; real IPC, routing, permission,
 * projection, durable Radius receipt, and composer code remain in use. */
/* global process, AbortController, setTimeout */
export async function installClaudeSubagentClientFixture(e, require, conversationId) {
  if (process.env.BSHELL_TEST_BRIDGE !== '1' || !conversationId.startsWith('claude-clipping-fixture-')) throw Error('Isolated synthetic fixture required')
  const fs = require('node:fs'), path = require('node:path'), { pathToFileURL } = require('node:url')
  const chunks = path.join(e.app.getAppPath(), 'out/main/chunks')
  const moduleFile = fs.readdirSync(chunks).find(file => file.endsWith('.js') && fs.readFileSync(path.join(chunks, file), 'utf8').includes('configureTestHooks('))
  if (!moduleFile) throw Error('Built Claude test-client hook missing')
  // Inspector Runtime.evaluate does not inherit Node's ESM import callback.
  // Use the native main-context loader so this returns the real cached singleton.
  const vm = require('node:vm')
  const module = await vm.runInThisContext(`import(${JSON.stringify(pathToFileURL(path.join(chunks, moduleFile)).href)})`, {
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })
  const manager = Object.values(module).find(value => typeof value?.configureTestHooks === 'function')
  if (!manager) throw Error('Built Claude session manager export missing')
  const historyFile = path.join(process.env.RADIUS_HOME, 'state', 'synthetic-child-sdk-history.json')
  fs.mkdirSync(path.dirname(historyFile), { recursive: true })
  fs.writeFileSync(historyFile, '[]')
  const state = globalThis.__claudeSubagentProof = { parentEvents: [], parentEnds: [], sent: [], childInputs: [], permission: null, error: null, done: false }
  manager.configureTestHooks({
    resolveNativeConfig: async () => ({ connected: true, mode: 'claude-config', env: { HOME: process.env.HOME } }),
    subagentHistory: {
      listSubagents: async session => session === 'synthetic' ? ['child'] : [],
      getSubagentMessages: async (session, child, options = {}) => session === 'synthetic' && child === 'child'
        ? JSON.parse(fs.readFileSync(historyFile, 'utf8')).slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100)) : [],
    },
    createClient: options => {
      const queue = []; let waiter, closed = false
      const push = message => {
        const value = { session_id: 'synthetic', uuid: require('node:crypto').randomUUID(), ...message }
        if (waiter) { const resolve = waiter; waiter = null; resolve({ value, done: false }) }
        else queue.push(value)
      }
      const result = () => push({ type: 'result', subtype: 'success', is_error: false, result: 'Synthetic transport complete', num_turns: 1 })
      return {
        start: () => ({ [Symbol.asyncIterator]: () => ({ next: () => queue.length
          ? Promise.resolve({ value: queue.shift(), done: false }) : closed
            ? Promise.resolve({ done: true }) : new Promise(resolve => { waiter = resolve }) }) }),
        sendUserMessage: (text, _images, _priority, uuid) => {
          state.sent.push({ text, uuid })
          if (state.sent.length === 1) { push({ type: 'system', subtype: 'init', model: 'synthetic-claude-fixture', tools: [] }); result(); return true }
          void (async () => {
            const toolUseId = 'synthetic-child-followup-send'
            const hook = options.sdkOptions.hooks.PreToolUse.at(-1).hooks[0]
            const gate = await hook({ hook_event_name: 'PreToolUse', session_id: 'synthetic', cwd: process.env.HOME,
              tool_name: 'SendMessage', tool_use_id: toolUseId,
              tool_input: { to: 'child', summary: 'Follow up', message: 'Replaced by the actual scoped user input gate' } }, toolUseId, { signal: new AbortController().signal })
            const input = gate.hookSpecificOutput?.updatedInput
            if (gate.hookSpecificOutput?.permissionDecision === 'deny' || input?.to !== 'child' || !input.message) throw Error('Real child send gate rejected the synthetic model call')
            state.childInputs.push({ agentId: input.to, message: input.message })
            const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
            history.push({ type: 'user', message: { role: 'user', content: `<teammate-message teammate_id="parent">\n${input.message}\n</teammate-message>` } })
            fs.writeFileSync(historyFile, JSON.stringify(history))
            push({ type: 'system', subtype: 'task_started', task_id: 'child', run_id: 'followup-001', tool_use_id: toolUseId,
              task_type: 'local_agent', description: 'Layout review', subagent_type: 'general-purpose', is_backgrounded: true })
            push({ type: 'assistant', agent_id: 'child', parent_tool_use_id: toolUseId, message: { id: 'child-followup-thinking', content: [
              { type: 'text', text: 'I received the follow-up in the same child. Checking the requested typography sample.' },
              { type: 'tool_use', id: 'child-permission-command', name: 'Bash', input: { command: 'printf "g j p q y"' } },
            ] } })
            const permission = await options.sdkOptions.canUseTool('Bash', { command: 'printf "g j p q y"' }, {
              toolUseID: 'child-permission-command', agentID: 'child', signal: new AbortController().signal,
            })
            state.permission = permission.behavior
            if (permission.behavior !== 'allow') throw Error('Synthetic child action was not approved')
            push({ type: 'user', agent_id: 'child', parent_tool_use_id: toolUseId, message: { content: [
              { type: 'tool_result', tool_use_id: 'child-permission-command', content: 'Synthetic output: g j p q y. No shell command ran.' },
            ] } })
            await new Promise(resolve => setTimeout(resolve, 1500))
            push({ type: 'assistant', agent_id: 'child', parent_tool_use_id: toolUseId, message: { id: 'child-followup-final', content: [
              { type: 'text', text: 'CHILD_FOLLOWUP_DONE — g j p q y remain legible. Same-child routing and approval exercised with synthetic SDK transport; no live Claude request.' },
            ] } })
            push({ type: 'system', subtype: 'task_notification', task_id: 'child', run_id: 'followup-001', status: 'completed' })
            result(); state.done = true
          })().catch(error => { state.error = String(error); push({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [String(error)] }) })
          return true
        },
        interrupt: async () => {}, stopTask: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
        close: () => { closed = true; if (waiter) waiter({ done: true }) },
      }
    },
  })
  const request = { requestId: 'synthetic-parent-connect', conversationId, sessionId: conversationId,
    request: { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Connect the synthetic local Claude SDK fixture.' }] }] },
    context: { identity: {}, runtime: { model: 'claude-code/opus-4-8', chatMode: 'agent', permissionMode: 'default', intelligenceLevel: 'high', speed: 'standard' } } }
  await manager.startTurn({ requestId: request.requestId, chatId: conversationId, cwd: process.env.HOME, request,
    sink: { emitEvent() {}, emitCanonicalEvents: events => state.parentEvents.push(...events),
      end: value => {
        if (!value.ok && value.message) state.error = value.message
        state.parentEnds.push(value)
      } } })
  if (state.error) throw Error(state.error)
  state.parentSnapshot = JSON.stringify({ events: state.parentEvents, ends: state.parentEnds })
  return { installed: true, sessionId: 'synthetic', threadId: 'claude:synthetic:child', parentEnds: state.parentEnds.length }
}
