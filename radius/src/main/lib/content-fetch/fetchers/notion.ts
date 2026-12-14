// Notion page fetcher — runs an in-tab DOM script that opens the
// analytics tab to ensure all blocks render, scrolls the page to load
// virtualized content, then extracts the page text + every visible
// table as markdown.

import type { ContentFetchErrorCategory } from './errors.ts'
import {
  ContentFetchError,
  networkError,
  notFoundError,
  parsingError,
  timeoutError,
  validationError,
} from './errors.ts'
import { CONTENT_FETCH_FLAGS } from './feature-flags.ts'
import type { ContentFetcher } from './types.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

const ANALYTICS_WAIT_TIMEOUT_MS = 2000
const POLL_INTERVAL_MS = 50

type PageNotionResult =
  | {
      ok: true
      page: string
      tables: string[]
      hadAnalyticsTab: boolean
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const NOTION_DOM_SCRIPT = `
(async () => {
  const ANALYTICS_WAIT_TIMEOUT_MS = ${ANALYTICS_WAIT_TIMEOUT_MS};
  const POLL_INTERVAL_MS = ${POLL_INTERVAL_MS};
  const markerId = 'arc-notion-analytics-ready';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (resolveValue, timeoutMs = ANALYTICS_WAIT_TIMEOUT_MS) => {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      const value = resolveValue();
      if (value) return value;
      await sleep(POLL_INTERVAL_MS);
    }
    return null;
  };
  const xpathAll = (root, expression) => {
    const result = document.evaluate(
      expression,
      root,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null
    );
    const nodes = [];
    for (let index = 0; index < result.snapshotLength; index += 1) {
      nodes.push(result.snapshotItem(index));
    }
    return nodes.filter(Boolean);
  };
  const textOf = (node) => (node?.innerText || node?.textContent || '').replace(/\\u00a0/g, ' ').trim();
  const escapeCell = (value) => String(value || '').replace(/\\|/g, '\\\\|').replace(/\\s+/g, ' ').trim();
  const markdownTable = (headers, rows) => {
    const width = Math.max(headers.length, ...rows.map((row) => row.length), 0);
    if (width === 0 || rows.length === 0) return '';
    const normalizedHeaders = Array.from({ length: width }, (_unused, index) =>
      escapeCell(headers[index] || 'Column ' + (index + 1))
    );
    const normalizedRows = rows.map((row) =>
      Array.from({ length: width }, (_unused, index) => escapeCell(row[index] || ''))
    );
    return [
      '| ' + normalizedHeaders.join(' | ') + ' |',
      '| ' + normalizedHeaders.map(() => '---').join(' | ') + ' |',
      ...normalizedRows.map((row) => '| ' + row.join(' | ') + ' |'),
    ].join('\\n');
  };

  try {
    if (!document.getElementById(markerId)) {
      const meta = document.createElement('meta');
      meta.id = markerId;
      meta.name = markerId;
      meta.content = 'true';
      document.documentElement.appendChild(meta);
    }

    let analyticsButton = document.querySelector('#UpdateSidebar-tab-1');
    let topbarButton = null;
    if (!analyticsButton) {
      const found = await waitFor(() => {
        analyticsButton = document.querySelector('#UpdateSidebar-tab-1');
        topbarButton = document.querySelector('.notion-topbar-action-buttons [role="button"]');
        return analyticsButton || topbarButton;
      });
      if (found && topbarButton && !analyticsButton) {
        await sleep(100);
        analyticsButton = document.querySelector('#UpdateSidebar-tab-1');
        if (!analyticsButton) {
          globalThis.__arc_notion_analytics_opened_via_topbar = true;
          topbarButton.click();
          analyticsButton = await waitFor(() => document.querySelector('#UpdateSidebar-tab-1'));
        }
      }
    }
    if (analyticsButton) analyticsButton.click();

    const pageNode =
      document.evaluate(
        '//*[contains(@class,"notion-page-content")]',
        document,
        null,
        XPathResult.FIRST_ORDERED_NODE_TYPE,
        null
      ).singleNodeValue || document.querySelector('[data-block-id]');
    if (pageNode?.scrollIntoView) {
      pageNode.scrollIntoView({ block: 'start' });
      await sleep(150);
      window.scrollBy(0, Math.min(600, Math.max(0, document.body.scrollHeight - window.innerHeight)));
      await sleep(150);
      pageNode.scrollIntoView({ block: 'start' });
    }

    const page = textOf(pageNode);
    const tableRoots = [...document.querySelectorAll('.notion-table-view')];
    const tables = tableRoots
      .map((tableRoot) => {
        const headers = xpathAll(
          tableRoot,
          './/*[contains(concat(" ",@class," ")," notion-table-view-header-cell ")]'
        ).map(textOf).filter(Boolean);
        const rows = xpathAll(
          tableRoot,
          './/*[contains(concat(" ",@class," ")," notion-table-view-row ")]'
        ).map((row) =>
          xpathAll(
            row,
            './/*[contains(concat(" ",@class," ")," notion-table-view-cell ")]'
          ).map(textOf)
        ).filter((row) => row.some(Boolean));
        return markdownTable(headers, rows);
      })
      .filter(Boolean);

    // A real Notion *page* has \`.notion-page-content\` (or at least a
    // \`[data-block-id]\` root) producing non-empty text. The notion
    // dashboard, settings panes, and workspace selector lack both —
    // returning ok:true on those would hand the agent an empty stub
    // markdown body. Require visible page text to claim ok:true; the
    // adapter falls non-page urls through to the generic extractor.
    if (!page) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'Not a Notion page (no notion-page-content body text)',
        isBenign: true,
      });
    }
    return JSON.stringify({
      ok: true,
      page,
      tables,
      hadAnalyticsTab: Boolean(analyticsButton),
    });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      category: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error),
    });
  }
})();
`

function isNotionUrl(url: URL): boolean {
  return url.hostname === 'www.notion.so' || url.hostname.endsWith('.notion.site')
}

function parsePageResult(raw: string): PageNotionResult {
  try {
    return JSON.parse(raw) as PageNotionResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse Notion extraction result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(
  result: Extract<PageNotionResult, { ok: false }>,
  method: string,
): ContentFetchError {
  const opts = {
    integrationName: notionFetcher.name,
    method,
    isBenign: result.isBenign,
  }
  switch (result.category) {
    case 'VALIDATION':
      return validationError(result.message, opts)
    case 'NOT_FOUND':
      return notFoundError(result.message, opts)
    case 'PARSING':
      return parsingError(result.message, opts)
    case 'TIMEOUT':
      return timeoutError(result.message, opts)
    case 'NETWORK':
      return networkError(result.message, opts)
    case 'INTERNAL':
    default:
      return new ContentFetchError('INTERNAL', result.message, opts)
  }
}

function formatNotionMarkdown(result: Extract<PageNotionResult, { ok: true }>): string {
  const lines = ['# Notion Page']
  const page = result.page.trim()
  if (page) {
    lines.push('')
    lines.push(page)
  }

  result.tables.forEach((table, index) => {
    const trimmed = table.trim()
    if (!trimmed) return
    lines.push('')
    lines.push(`### Table ${index + 1}`)
    lines.push('')
    lines.push(trimmed)
  })

  return lines.join('\n')
}

export const notionFetcher: ContentFetcher = {
  name: 'notion',
  version: '1',
  match(url, descriptor) {
    return isNotionUrl(url) && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    if (!CONTENT_FETCH_FLAGS.NOTION_AUTO_TOOLS) {
      return {
        ok: false,
        error: validationError('Notion integration disabled', {
          integrationName: notionFetcher.name,
          method: 'dom-xpath',
          isBenign: true,
        }),
      }
    }

    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: notFoundError('No tab id was provided for Notion extraction', {
          integrationName: notionFetcher.name,
          method: 'dom-xpath',
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, NOTION_DOM_SCRIPT, ctx.signal)
    const result = parsePageResult(raw)
    if (!result.ok) {
      return {
        ok: false,
        error: errorFromPageResult(result, 'dom-xpath'),
      }
    }

    return {
      ok: true,
      content: {
        markdown: formatNotionMarkdown(result),
        raw,
        mediaType: 'text/markdown',
      },
      method: 'dom-xpath',
    }
  },
}
