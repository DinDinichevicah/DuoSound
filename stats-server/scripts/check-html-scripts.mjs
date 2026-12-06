import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(process.cwd(), '..');
const files = ['app.html', 'youtube.html', 'index.html', 'forest3d.html'];
let checked = 0;
for (const file of files) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  const tags = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
  let index = 0;
  for (const match of tags) {
    const attrs = match[1] || '';
    const source = match[2] || '';
    if (/\bsrc\s*=/.test(attrs) || /type\s*=\s*["']importmap["']/i.test(attrs) || !source.trim()) continue;
    const parseable = source.replace(/^\s*import\s+.*?;\s*$/gm, '');
    new vm.Script('(async function(){\\n' + parseable + '\\n})', { filename: file + ':inline-script-' + (++index) });
    checked++;
  }
}
console.log('Checked ' + checked + ' inline JavaScript blocks across ' + files.length + ' HTML files.');
