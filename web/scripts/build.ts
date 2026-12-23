// Builds the web app into dist/: compiles src with tsc, copies the page and the vendor files, and
// points bare `preact` imports at the served copies. The server's CSP forbids inline scripts, so an
// import map can't do that instead.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const require = createRequire(join(root, 'package.json'));
const preactDir = dirname(require.resolve('preact/package.json'));
const jsqrDir = dirname(require.resolve('jsqr/package.json'));
// uqr doesn't export its package.json.
const uqrDist = dirname(require.resolve('uqr'));

const VENDOR: Record<string, string> = {
  preact: '/vendor/preact.mjs',
  'preact/hooks': '/vendor/preact-hooks.mjs',
  'preact/jsx-runtime': '/vendor/preact-jsx-runtime.mjs',
  uqr: '/vendor/uqr.mjs',
};

/** Rewrites `from "preact…"`, `from "uqr"` and `import "…"` of them to the served paths. */
export function rewriteImports(js: string): string {
  return js.replace(/\b(from|import)(\s*)(["'])(preact(?:\/hooks|\/jsx-runtime)?|uqr)\3/g, (all, kw: string, sp: string, q: string, spec: string) =>
    VENDOR[spec] ? `${kw}${sp}${q}${VENDOR[spec]}${q}` : all,
  );
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function build() {
  rmSync(dist, { recursive: true, force: true });
  const tsc = spawnSync('tsc', ['-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (tsc.status !== 0) {
    console.error(tsc.error ? `Couldn't run tsc: ${tsc.error.message}. Run this with npm run build -w web.` : 'tsc failed');
    process.exit(1);
  }
  for (const f of walk(join(dist, 'js')).filter((f) => f.endsWith('.js'))) {
    writeFileSync(f, rewriteImports(readFileSync(f, 'utf8')));
  }

  for (const f of ['index.html', 'styles.css', 'icon.svg']) copyFileSync(join(root, f), join(dist, f));

  const vendor = join(dist, 'vendor');
  mkdirSync(vendor, { recursive: true });
  const files: [string, string][] = [
    [join(preactDir, 'dist/preact.mjs'), 'preact.mjs'],
    [join(preactDir, 'hooks/dist/hooks.mjs'), 'preact-hooks.mjs'],
    [join(preactDir, 'jsx-runtime/dist/jsxRuntime.mjs'), 'preact-jsx-runtime.mjs'],
    [join(uqrDist, 'index.mjs'), 'uqr.mjs'],
  ];
  for (const [from, to] of files) {
    // Drops the source map comment: the maps aren't copied.
    const js = rewriteImports(readFileSync(from, 'utf8')).replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, '\n');
    writeFileSync(join(vendor, to), js);
  }
  copyFileSync(join(jsqrDir, 'dist/jsQR.js'), join(vendor, 'jsQR.js'));
  // Hash the delivered contents, not mtimes, so rebuilding unchanged code does not reload clients.
  const hash = createHash('sha256');
  for (const file of walk(dist).sort()) {
    hash.update(file.slice(dist.length));
    hash.update(readFileSync(file));
  }
  const id = hash.digest('hex');
  writeFileSync(join(dist, 'build.json'), JSON.stringify({ id }));
  const html = join(dist, 'index.html');
  writeFileSync(html, readFileSync(html, 'utf8').replace('</head>', `<meta name="confidence-build" content="${id}"></head>`));
  console.log(`Built ${dist}`);
}

if (import.meta.main) build();
