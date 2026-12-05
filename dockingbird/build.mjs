import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = new URL('./', import.meta.url);
const output = new URL('./dist/', root);
const workerDir = new URL('./_worker.js/', output);
await rm(output, { recursive: true, force: true });
await mkdir(workerDir, { recursive: true });
await cp(new URL('./public/', root), output, { recursive: true });
await cp(new URL('./worker.mjs', root), new URL('index.js', workerDir));
for (const module of ['portal.mjs', 'license_portal.mjs', 'portal_licenses.mjs', 'turnstile.mjs']) {
  await cp(new URL(module, root), new URL(module, workerDir));
}
await writeFile(new URL('_routes.json', output), JSON.stringify({ version: 1, include: ['/*'], exclude: [] }, null, 2) + '\n');
console.log(`Dockingbird built: ${fileURLToPath(output)}`);
