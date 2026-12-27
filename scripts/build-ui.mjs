import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function build() {
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'ui', 'app.js')],
    bundle: true,
    format: 'esm',
    minify: true,
    write: false,
    target: ['es2022'],
  });

  const jsBundle = result.outputFiles[0].text;
  const css = await fsp.readFile(path.join(root, 'ui', 'styles.css'), 'utf8');
  const template = await fsp.readFile(path.join(root, 'ui', 'template.html'), 'utf8');

  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => jsBundle);

  const outDir = path.join(root, 'ui', 'dist');
  await fsp.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, 'dashboard.html');
  await fsp.writeFile(outPath, html, 'utf8');

  const sizeKb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built single-file MCP App dashboard: ${outPath} (${sizeKb} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
