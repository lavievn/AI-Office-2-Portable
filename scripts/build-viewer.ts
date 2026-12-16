import { publicId, publicText } from '../src/liveViewer.ts';
import { readFile, writeFile, mkdir, cp, rm, access } from 'node:fs/promises';
import { resolve } from 'node:path';
const out = resolve('viewer-dist');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
// Explicit allowlist: dashboard, backend, configuration and credentials never ship.
await cp('public/js', `${out}/js`, { recursive: true });
await rm(`${out}/js/dashboard.js`);
await cp('public/css/hub-language.css', `${out}/js/hub-language.css`);
await cp('public/models', `${out}/models`, { recursive: true });
// An empty optional model catalogue keeps procedural-only exports free of 404s.
try { await access(`${out}/models/manifest.json`); }
catch { await writeFile(`${out}/models/manifest.json`, '{}\n'); }
await cp('node_modules/three', `${out}/vendor/three`, { recursive: true });
for (const font of ['be-vietnam-pro', 'noto-serif']) await cp(`node_modules/@fontsource/${font}`, `${out}/vendor/fonts/${font}`, { recursive: true });
const html = (await readFile('public/3d.html', 'utf8'))
  .replace('href="/css/hub-language.css"', 'href="./js/hub-language.css"')
  .replace('src="/js/hub-language.js"', 'src="./js/hub-language.js"')
  .replaceAll('"/vendor/', '"./vendor/').replace('src="/js/main.js"', 'src="./js/main.js"')
  .replace('src="/js/main.js?v=office-fun-r2b"', 'src="./js/main.js?v=office-fun-r2b"')
  .replace('__OFFICE_TOKEN__', '').replace('<head>', '<head><style>#btn-brief,#btn-add,#btn-attach,#p-stop,#p-reset,#p-edit,#p-del,#composer,#perms,#toolbar a{display:none!important}#btn-depts,#btn-cost{display:inline-flex!important}</style><script src="./viewer-mode.js"></script>');
await writeFile(`${out}/index.html`, html);
await writeFile(`${out}/viewer-mode.js`, `window.READ_ONLY_VIEWER = true;\n`);
// Scene loaders use the same models; only their asset base changes for Pages subpaths.
for (const file of ['assets.js', 'mixamo.js']) {
  const path = `${out}/js/scene/${file}`;
  await writeFile(path, (await readFile(path, 'utf8')).replaceAll("'/models/", "'./models/").replaceAll('`/models/', '`./models/').replaceAll("'/vendor/", "'./vendor/"));
}
// Bake only presentation data, never the office config or agent credentials.
const config = JSON.parse(await readFile('office.config.json', 'utf8'));
const departments = config.departments.map(({ id, name, color, x, z, w, d, style }) => ({ id: publicId(id), name: publicText(name), color, x, z, w, d, style: { shape: style?.shape, screenTheme: style?.screenTheme, seed: style?.seed, label: publicText(style?.label) } }));
const seats = Object.fromEntries(config.agents.map(a => [publicId(a.id), publicId(a.departmentId)]));
await writeFile(`${out}/viewer-layout.json`, JSON.stringify({ departments, seats }));
console.log('Static 3D viewer built in viewer-dist/');
