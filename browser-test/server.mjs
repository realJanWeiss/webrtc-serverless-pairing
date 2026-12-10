import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import process from 'node:process'

const files = new Map([
  ['/', ['text/html; charset=utf-8', await readFile(new URL('./pairing.html', import.meta.url))]],
])
for (const name of ['index', 'pairing-code', 'pairing-connection', 'pairing-error']) {
  const path = `/dist/${name}.js`
  files.set(path, [
    'text/javascript; charset=utf-8',
    await readFile(new URL(`..${path}`, import.meta.url)),
  ])
}

createServer((request, response) => {
  const file = files.get(request.url)
  if (!file) {
    response.writeHead(404).end()
    return
  }
  const [contentType, body] = file
  response.writeHead(200, { 'Content-Type': contentType }).end(body)
}).listen(Number(process.argv[2]), '127.0.0.1')
