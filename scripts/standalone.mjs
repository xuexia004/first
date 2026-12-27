// Also usable under file:// and on subpaths. Ship only this HTML, never the full server.
import { readFileSync, writeFileSync } from 'node:fs'
import { markdownLicenses } from './markdown-licenses.mjs'
const read = (name) => readFileSync(name, 'utf8')
const libs = ['partial-json', 'react', 'react-dom', 'scheduler', 'lucide-react',
  '@fontsource-variable/newsreader', '@fontsource-variable/dm-sans']
const notices = [
  read('licenses/pi-MIT.txt'),
  read('node_modules/@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE'),
  ...libs.map((lib) => lib + '\n' + read('node_modules/' + lib + '/LICENSE')),
  ...markdownLicenses(),
].join('\n\n').replaceAll('--', '—')
const inline = (file) => 'data:image/svg+xml;base64,' + readFileSync('public/' + file).toString('base64')
const output = 'showcase/index.html'
const html = read(output)
  .replace(/<script [^>]*src="\.\/(assets\/[^"]+\.js)"[^>]*><\/script>/, (_, file) =>
    '<script type="module">' + read('showcase/' + file).replaceAll('/lens.svg', inline('lens.svg'))
      .replace(/<\/script/gi, '<\\/script') + '</script>')
  .replace(/<link [^>]*href="\.\/(assets\/[^"]+\.css)"[^>]*>/, (_, file) =>
    '<style>' + read('showcase/' + file).replace(/(?:\.\/|\.\.\/|\/)hills\.svg/g, inline('hills.svg')) + '</style>')
  .replace(/<meta (?:property="og:|name="twitter:)[^>]+>|<link rel="(?:apple-touch-icon|canonical)"[^>]+>/g, '')
  .replace(/src="(?:\.\/|\/)lens\.svg"/g, 'src="' + inline('lens.svg') + '"')
  .replace(/href="[^"]*lens\.svg"/, 'href="' + inline('lens.svg') + '"')
  .replace('<head>', `<head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">`)
if (!html.includes('<style>') || !html.includes('<script type="module">') || html.includes('hills.svg'))
  throw Error('Unexpected assets, standalone build is incomplete')
writeFileSync(output, html + '\n<!-- Third-party licenses\n' + notices + '\n-->\n')
console.log('Offline demo ready:', output)
