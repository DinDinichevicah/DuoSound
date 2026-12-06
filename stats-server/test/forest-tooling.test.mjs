import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(await readFile(path.join(root, 'fixtures/songs300.json'), 'utf8'));
const source = await readFile(path.resolve(root, '../../forest3d.html'), 'utf8');
const deployed = await readFile(path.join(root, 'public/forest3d.html'), 'utf8');

test('fixture contains 300 unique tracks with valid plays and moods', () => {
  assert.equal(fixture.length, 300);
  assert.equal(new Set(fixture.map(song => song.name)).size, 300);
  for (const song of fixture) {
    assert.ok(song.name.length > 0);
    assert.ok(Number.isInteger(song.plays) && song.plays >= 0 && song.plays <= 1000);
    assert.ok(['energetic', 'sad', 'calm'].includes(song.mood));
  }
});

test('root and deployed forest copies stay byte-identical', () => {
  assert.equal(source, deployed);
});

test('forest preserves the core growth contract and uses local Three.js', () => {
  for (const marker of [
    'const MAX_BRANCHES = 1000',
    'const MAX_PARTICLES = 1000',
    'const MAX_FIREFLIES = 500',
    'const MAX_LIANAS = 100',
    'const HEIGHT_PER_PLAY = 0.045',
    'const SMALL_FROM = 30',
    "d.type === 'bulk'",
    "d.type === 'upsert'"
  ]) assert.ok(source.includes(marker), `Missing contract marker: ${marker}`);
  assert.ok(source.includes('/vendor/three/build/three.module.js'));
  assert.ok(source.includes('/vendor/three/examples/jsm/'));
  assert.ok(!source.includes('cdn.jsdelivr.net/npm/three@'));
});
