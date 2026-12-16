import { createServer } from 'node:http'

import {
  renderOAuthErrorHtml,
  renderOAuthSuccessHtml,
} from '../src/main/lib/agent-auth/oauth-page.ts'

const DEFAULT_PORT = 1466
const host = '127.0.0.1'
const port = Number(process.env.PORT ?? DEFAULT_PORT)

const server = createServer((request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host ?? `${host}:${port}`}`)
  const html = url.pathname === '/error'
    ? renderOAuthErrorHtml(
        'Codex',
        url.searchParams.get('message') ?? 'State mismatch. Return to Radius and try connecting again.',
      )
    : renderOAuthSuccessHtml()

  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
  })
  response.end(html)
})

server.on('error', (error) => {
  console.error(error)
  process.exitCode = 1
})

server.listen(port, host, () => {
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  console.log(`Pi OAuth page preview: http://${host}:${actualPort}/`)
  console.log(`Error state preview:    http://${host}:${actualPort}/error`)
})
