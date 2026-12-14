// Inspector-only benchmark helper. Observe the product's existing subscription;
// never connect a synthetic client under the renderer's WebContents identity.
// The production IPC boundary intentionally permits one client per document.
function observeWindowSessionClients(electron, { measurePayloads = false } = {}) {
  const entries = new Map();
  let disposed = false;
  const handlers = electron.ipcMain._invokeHandlers;
  const commandHandler = handlers.get('browser-runtime:command');
  const productCommands = [];
  const observeCommand = async function (event, token, command) {
    const record = { senderId: event.sender.id, type: command?.type,
      capability: command?.capability, command: command?.command, settled: false, rejected: false };
    productCommands.push(record);
    try {
      const result = await commandHandler.call(this, event, token, command);
      record.settled = true;
      return result;
    } catch (error) {
      record.settled = true; record.rejected = true;
      record.error = String(error);
      throw error;
    }
  };
  handlers.set('browser-runtime:command', observeCommand);
  const watch = (window) => {
    if (disposed || entries.has(window.id)) return;
    const sender = window.webContents;
    const original = sender.send;
    const entry = { sender, original, token: null, events: 0, revisions: [], tokens: new Set(),
      estimatedJsonBytes: 0, maximumJsonBytes: 0, payloadMeasurementFailures: 0 };
    entry.send = function (channel, value, ...args) {
      if (channel === 'browser-runtime:event' && typeof value?.token === 'string') {
        entry.token = value.token;
        entry.tokens.add(value.token);
        entry.events++;
        const revision = value.type === 'snapshot' ? value.snapshot?.revision : value.change?.revision;
        if (Number.isSafeInteger(revision)) entry.revisions.push(revision);
        if (measurePayloads) {
          // Explicit work-count diagnostic: JSON UTF-8 is an estimate, not
          // Chromium's structured-clone wire size or a latency-neutral trace.
          try {
            const bytes = Buffer.byteLength(JSON.stringify(value));
            entry.estimatedJsonBytes += bytes;
            entry.maximumJsonBytes = Math.max(entry.maximumJsonBytes, bytes);
          } catch { entry.payloadMeasurementFailures++; }
        }
      }
      return original.call(this, channel, value, ...args);
    };
    sender.send = entry.send;
    entries.set(window.id, entry);
  };
  const created = (_event, window) => watch(window);
  electron.app.on('browser-window-created', created);
  for (const window of electron.BrowserWindow.getAllWindows()) watch(window);
  return {
    token(window) { return entries.get(window.id)?.token ?? null; },
    command(window, command) {
      const token = entries.get(window.id)?.token;
      if (disposed || !token) throw Error('No observed product window client');
      return commandHandler(
        { sender: window.webContents, senderFrame: window.webContents.mainFrame }, token, command);
    },
    snapshot() {
      // Do not persist subscription tokens, only delivery evidence.
      return [...entries].map(([windowId, entry]) => ({ windowId, events: entry.events,
        tokenCount: entry.tokens.size, revisions: [...entry.revisions],
        ...(measurePayloads ? { estimatedJsonBytes: entry.estimatedJsonBytes,
          maximumJsonBytes: entry.maximumJsonBytes, payloadMeasurementFailures: entry.payloadMeasurementFailures } : {}) }));
    },
    productCommands() { return productCommands.map(command => ({ ...command })); },
    dispose() {
      if (disposed) return;
      disposed = true;
      electron.app.removeListener('browser-window-created', created);
      if (handlers.get('browser-runtime:command') === observeCommand) handlers.set('browser-runtime:command', commandHandler);
      for (const entry of entries.values()) {
        if (entry.sender.send === entry.send) entry.sender.send = entry.original;
        entry.token = null;
        entry.tokens.clear();
      }
    },
  };
}

module.exports = { observeWindowSessionClients };
