import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = existsSync(join(here, '../apps/web/server.mjs'))
  ? join(here, '..')
  : (existsSync(join(here, 'server.mjs')) ? join(here, '../..') : process.cwd());

const webRoot = existsSync(join(root, 'apps/web')) ? join(root, 'apps/web') : root;

const filesToCheck = [
  join(webRoot, 'server.mjs'),
  join(webRoot, 'seed.mjs'),
  join(webRoot, 'public/app.js')
];

for (const file of filesToCheck) {
  if (existsSync(file)) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) console.warn('[build check warning]', r.stderr);
  }
}

const pub = join(webRoot, 'public');
const out = join(root, 'dist');
mkdirSync(out, { recursive: true });

// Eliminar vista previa HTML si existía de builds previos para no exponer código ni seed
const prevPreview = join(out, 'Abundance-Clinic-OS-Vista-Previa.html');
if (existsSync(prevPreview)) rmSync(prevPreview, { force: true });

if (existsSync(pub)) {
  for (const f of ['app.js', 'styles.css', 'favicon.svg', 'favicon.png', 'logo.png', 'index.html', 'manifest.webmanifest', 'sw.js']) {
    const src = join(pub, f);
    if (!existsSync(src)) continue;
    if (f === 'styles.css') {
      const minCss = readFileSync(src, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([{}:;,])\s*/g, '$1')
        .trim();
      writeFileSync(join(out, f), minCss, 'utf8');
      continue;
    }
    writeFileSync(join(out, f), readFileSync(src));
  }
  const assetsDir = join(pub, 'assets');
  if (existsSync(assetsDir)) {
    mkdirSync(join(out, 'assets'), { recursive: true });
    for (const af of ['mattioli-lsf-logo.png', 'mattioli-mark.png', 'mattioli-header-logo.png']) {
      const asrc = join(assetsDir, af);
      if (existsSync(asrc)) writeFileSync(join(out, 'assets', af), readFileSync(asrc));
    }
  }
}

// Minificar dist/app.js en producción sin source maps
const distApp = join(out, 'app.js');
if (existsSync(distApp)) {
  const esb = spawnSync('npx', ['--yes', 'esbuild', distApp, '--minify', '--legal-comments=none', `--outfile=${distApp}`, '--allow-overwrite'], {
    encoding: 'utf8',
    shell: true,
    timeout: 25000
  });
  if (esb.status === 0) {
    console.log('✓ dist/app.js minificado y sin comentarios.');
  }
  const chk = spawnSync(process.execPath, ['--check', distApp], { encoding: 'utf8' });
  if (chk.status !== 0) {
    writeFileSync(distApp, readFileSync(join(pub, 'app.js')));
  }
}

console.log('✓ Build completado con éxito. Archivos estáticos generados en dist/.');
