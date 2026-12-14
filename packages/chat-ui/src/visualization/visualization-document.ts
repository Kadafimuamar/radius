import { buildMcpAppCsp, type McpUiHostContext } from '@inspector/chat-core/mcp-apps'
import { VISUALIZATION_CSP, type VisualizationSnapshot } from '@inspector/chat-core/visualization'
export { VISUALIZATION_CSP } from '@inspector/chat-core/visualization'

export interface VisualizationRuntimeAssets { css: string; kit: string; bridge: string; calendar: string; lucide: string; floatingCore: string; floatingDom: string }
const script = (value: string) => `<script>${value.replace(/<\/script/gi, '<\\/script')}</script>`

export function buildVisualizationDocument(snapshot: VisualizationSnapshot, assets: VisualizationRuntimeAssets, theme: 'light' | 'dark', interactionDurationMs = 80, background?: string): string {
  const initial = JSON.stringify({ widgetState: snapshot.widgetState, designState: snapshot.designState, theme, background }).replace(/</g, '\\u003c')
  const kit = assets.kit
    .replace(/<script\b[^>]*\bsrc="[^"]+"[^>]*><\/script>/g, '')
    .replace('<!--__INLINE_VISUALIZATION_FRAGMENT__-->', () => snapshot.html)
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${VISUALIZATION_CSP}">
<style>${assets.css.replace(/<\/style/gi, '<\\/style')}
:root { --radius-interaction-duration: ${Number.isFinite(interactionDurationMs) ? interactionDurationMs : 80}ms; --font-text-md-size:14px; color-scheme:${theme}; }
html,body{margin:0;padding:0;min-height:0}body{display:flow-root;overflow-wrap:anywhere}html{background:transparent!important}
.radius-annotating *{cursor:crosshair!important}.radius-annotating *:hover{outline:1px dashed var(--foreground)}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body><script type="application/json" id="radius-visualization-initial">${initial}</script>
${script(assets.bridge)}${script(assets.floatingCore)}${script(assets.floatingDom)}${script(assets.lucide)}${script(assets.calendar)}
${kit}</body></html>`
}

/**
 * Lightweight, non-intrusive MCP Apps bootstrap injected into `skill-ui` and
 * `mcp-app` documents. Applies standardized MCP Apps host CSS variables on
 * boot and on `ui/notifications/host-context-changed`, auto-reports viewport
 * height when the View does not send its own `size-changed`, and handles
 * Escape / external anchor clicks without interfering with `@modelcontextprotocol/ext-apps`.
 */
const MCP_APP_BOOTSTRAP_SCRIPT = `(() => {
  const initialNode = document.getElementById('radius-mcp-app-initial');
  if (!initialNode) return;
  let initial = {};
  try { initial = JSON.parse(initialNode.textContent || '{}'); } catch {}
  initialNode.remove();
  const root = document.documentElement;
  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      root.dataset.theme = ctx.theme;
      root.style.colorScheme = ctx.theme;
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [key, value] of Object.entries(vars)) {
        if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string' && value.length <= 512) {
          root.style.setProperty(key, value);
        }
      }
    }
  }
  applyHostContext(initial.hostContext);
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.method === 'ui/notifications/host-context-changed') applyHostContext(msg.params);
    else if (msg.result && msg.result.hostContext) applyHostContext(msg.result.hostContext);
  });
  let sizeScheduled = false;
  function emitSize() {
    if (sizeScheduled || !document.body) return;
    sizeScheduled = true;
    requestAnimationFrame(() => {
      sizeScheduled = false;
      if (!document.body) return;
      const height = Math.ceil(Math.max(document.body.scrollHeight, document.body.getBoundingClientRect().height));
      const width = Math.ceil(document.body.getBoundingClientRect().width);
      parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width, height } }, '*');
    });
  }
  const observe = () => {
    if (!document.body) return;
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(emitSize).observe(document.body);
    emitSize();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe, { once: true });
  else observe();
  window.addEventListener('load', emitSize);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      parent.postMessage({ jsonrpc: '2.0', id: 'radius-esc-' + Date.now(), method: 'ui/request-display-mode', params: { mode: 'inline' } }, '*');
    }
  });
  document.currentScript?.remove();
})();`

/**
 * Build a sandboxed HTML5 document for an MCP App (`kind: 'mcp-app'`) or a
 * local user-defined skill UI renderer (`kind: 'skill-ui'`). Accepts either a
 * full HTML5 document or a bare HTML fragment, enforces declarative CSP
 * (zero network egress by default), and injects host theme variables.
 */
export function buildMcpAppDocument(
  snapshot: VisualizationSnapshot,
  hostContext: McpUiHostContext,
  interactionDurationMs = 80,
): string {
  const theme = hostContext.theme === 'dark' ? 'dark' : 'light'
  const csp = buildMcpAppCsp(snapshot.uiMeta?.csp)
  const initialJson = JSON.stringify({ hostContext }).replace(/</g, '\\u003c')
  const duration = Number.isFinite(interactionDurationMs) ? interactionDurationMs : 80
  const baseHead = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>
:root { --radius-interaction-duration: ${duration}ms; color-scheme: ${theme}; }
html, body { margin: 0; padding: 0; min-height: 0; }
body { display: flow-root; overflow-wrap: anywhere; font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif); font-size: var(--font-text-md-size, 14px); color: var(--color-text-primary, inherit); background: transparent; }
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style><script type="application/json" id="radius-mcp-app-initial">${initialJson}</script>${script(MCP_APP_BOOTSTRAP_SCRIPT)}`

  const raw = snapshot.html
  const isFullDocument = /<!doctype\b|<html\b/i.test(raw)
  if (!isFullDocument) {
    return `<!doctype html><html lang="en" data-theme="${theme}"><head>${baseHead}</head><body>${raw}</body></html>`
  }

  // Strip any existing CSP meta tag from untrusted HTML so our strict host CSP
  // is authoritative, then inject our head preamble right after `<head>`.
  const withoutAuthorCsp = raw.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
  if (/<head\b[^>]*>/i.test(withoutAuthorCsp)) {
    return withoutAuthorCsp.replace(/<head\b[^>]*>/i, (match) => `${match}${baseHead}`)
  }
  if (/<html\b[^>]*>/i.test(withoutAuthorCsp)) {
    return withoutAuthorCsp.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${baseHead}</head>`)
  }
  return `<!doctype html><html lang="en" data-theme="${theme}"><head>${baseHead}</head><body>${withoutAuthorCsp}</body></html>`
}
