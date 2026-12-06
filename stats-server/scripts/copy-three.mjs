import { cp, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const source = path.resolve(appRoot, 'node_modules/three');
const target = path.resolve(appRoot, 'public/vendor/three');

await mkdir(target, { recursive: true });
await cp(path.join(source, 'build'), path.join(target, 'build'), { recursive: true, force: true });
await cp(path.join(source, 'examples/jsm'), path.join(target, 'examples/jsm'), { recursive: true, force: true });
await copyFile(path.join(source, 'LICENSE'), path.join(target, 'LICENSE'));
console.log('Three.js 0.160.0 copied to public/vendor/three');
