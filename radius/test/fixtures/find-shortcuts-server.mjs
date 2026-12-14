// Manual native-input fixture. Run with `node test/fixtures/find-shortcuts-server.mjs`.
// Click an editor, then use Cmd+F / Cmd+G / Cmd+Shift+G. Toggle the checkbox
// to verify that a website consuming the event keeps ownership of the key.
import { createServer } from 'node:http'

const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname
  const framed = path === '/frame'
  const crossOrigin = path === '/cross-origin'
  const port = server.address().port
  const frameUrl = crossOrigin ? `http://localhost:${port}/frame` : '/frame'
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(`<!doctype html><meta charset="utf-8">
    <title>${framed ? 'Frame' : 'Shortcut laboratory'}</title>
    <style>
      body { font: 22px/1.6 system-ui; background: ${framed ? '#fff1cf' : '#e8f4ff'}; color: #18354c; padding: 24px }
      textarea { font: 22px system-ui } iframe { width: 85%; height: 360px }
    </style>
    <h1>${framed ? 'Focused iframe' : 'Shortcut laboratory'}</h1>
    <p>Search marker: garden garden garden.</p>
    <textarea placeholder="Focus here to test shortcuts"></textarea>
    <label><input id="consume" type="checkbox">Website handles Find</label>
    <p id="events">No keys yet</p>
    ${framed ? '' : `<p>Embedded editor:</p><iframe src="${frameUrl}"></iframe>
      <p><a href="/">Same-origin iframe test</a> · <a href="/cross-origin">Cross-origin iframe test</a></p>`}
    <script>
      const events = [];
      document.addEventListener('keydown', event => {
        if (!event.metaKey && !event.ctrlKey) return;
        if (document.querySelector('#consume').checked && ['f', 'g'].includes(event.key.toLowerCase())) {
          event.preventDefault();
        }
        events.push(event.key + ' prevented=' + event.defaultPrevented);
        document.querySelector('#events').textContent = events.slice(-4).join(' | ');
      });
    </script>`)
})

server.listen(0, '127.0.0.1', () => {
  console.log(`Open http://127.0.0.1:${server.address().port}/ in Radius`)
})
const stop = () => server.close()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
setTimeout(stop, 30 * 60 * 1000).unref()
