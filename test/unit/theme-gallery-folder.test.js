import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readThemeGallery,
  resolvePictureFile,
  findThemeGalleryPicture,
} from '../../src/node/server/theme-gallery-catalog.js';

const CREATED_DIRS = [];

function makeTempDir(prefix) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CREATED_DIRS.push(dir);
  return dir;
}

after(() => {
  for (let dir of CREATED_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const WEBP_HEADER = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(16)]);

function makeFolder(manifest, extraFiles = {}) {
  let dir = makeTempDir('theme-gallery-test-');
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'sample.webp'), WEBP_HEADER);
  for (let [name, bytes] of Object.entries(extraFiles)) fs.writeFileSync(path.join(dir, name), bytes);
  return dir;
}

const sampleEntry = (overrides = {}) => ({
  contract: 1,
  id: 'sample-one',
  family: 'sample',
  kind: 'skin',
  name: 'Sample one',
  description: 'Invented test record.',
  state: 'available',
  apply: { type: 'cascade', variant: 'modern' },
  thumbnail: { src: 'sample.webp', alt: 'Sample' },
  ...overrides,
});

test('folder records never keep a usable state or apply handle', () => {
  let dir = makeFolder({
    contract: 1,
    families: [{ id: 'sample', name: 'Sample', description: 'Invented family.', task: null }],
    entries: [{ ...sampleEntry(), modePictures: { dark: 'theme-pictures/default-dark.webp' } }],
  });
  let result = readThemeGallery({ dir, demo: false });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].state, 'concept');
  assert.equal(result.entries[0].apply, undefined);
  assert.equal(result.entries[0].internal, true);
  assert.equal(result.entries[0].modePictures, undefined);
});

test('invalid required fields and non-https links skip the entry with a notice', () => {
  let dir = makeFolder({
    contract: 1,
    families: [],
    entries: [
      sampleEntry({ id: 'bad-link', preview: 'http://example.invalid/x' }),
      sampleEntry({ id: 'no-kind', kind: undefined }),
    ],
  });
  let result = readThemeGallery({ dir, demo: false });
  assert.equal(result.entries.length, 0);
  assert.equal(result.notice, 'entries-skipped');
  assert.equal(result.skipped.length, 2);
});

test('a bad or missing picture keeps the entry without a thumbnail and adds a picture notice', () => {
  let dir = makeFolder({
    contract: 1,
    families: [],
    entries: [
      sampleEntry({ id: 'bad-thumb', thumbnail: { src: '../outside.webp', alt: 'x' } }),
      sampleEntry({ id: 'no-file', thumbnail: { src: 'missing.webp', alt: 'x' } }),
    ],
  });
  let result = readThemeGallery({ dir, demo: false });
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.thumbnail]), [['bad-thumb', null], ['no-file', null]]);
  assert.deepEqual(result.skipped.map((item) => item.kind), ['picture', 'picture']);
  assert.equal(result.notice, 'entries-skipped');
});

test('options are kept with their labels and values; duplicate ids are skipped', () => {
  let dir = makeFolder({
    contract: 1,
    families: [],
    entries: [
      sampleEntry({ options: [{ id: 'tone', label: 'Tone', values: ['warm', 'cool', ''] }, { id: 'x' }] }),
      sampleEntry(),
    ],
    ideas: [
      { id: 'idea-one', name: 'Idea', description: 'Invented idea.', task: null },
      { id: 'idea-one', name: 'Idea', description: 'Invented idea.', task: null },
    ],
  });
  let result = readThemeGallery({ dir, demo: false });
  assert.deepEqual(result.entries[0].options, [{ id: 'tone', label: 'Tone', values: ['warm', 'cool'] }]);
  assert.equal(result.entries.length, 1);
  assert.equal(result.ideas.length, 1);
  assert.equal(result.skipped.filter((item) => item.kind === 'idea').length, 1);
});

test('a missing kind is never accepted as a default', () => {
  let dir = makeFolder({ contract: 1, families: [], entries: [sampleEntry({ kind: undefined })] });
  let result = readThemeGallery({ dir, demo: false });
  assert.equal(result.entries.length, 0);
  assert.equal(result.skipped[0].reason, 'invalid entry record');
});

test('a rejected duplicate record is never served as a picture', () => {
  let dir = makeFolder({
    contract: 1,
    families: [],
    entries: [sampleEntry({ id: 'dup', kind: undefined })],
  });
  assert.equal(findThemeGalleryPicture({ dir, demo: false }, 'dup', 0), null);
});

test('a missing folder and demo mode give an empty result without a notice', () => {
  let dir = makeFolder({ contract: 1, families: [], entries: [sampleEntry()] });
  assert.deepEqual(readThemeGallery({ dir: path.join(dir, 'absent'), demo: false }).notice, null);
  let demo = readThemeGallery({ dir, demo: true });
  assert.equal(demo.entries.length, 0);
  assert.equal(demo.notice, null);
});

test('a picture is served only when it sits in the folder and its bytes match the type', () => {
  let outside = makeTempDir('theme-gallery-outside-');
  let target = path.join(outside, 'secret.webp');
  fs.writeFileSync(target, WEBP_HEADER);
  let dir = makeFolder({ contract: 1, families: [], entries: [sampleEntry()] }, {
    'fake.png': Buffer.from('<html>not a picture</html>'),
  });
  fs.symlinkSync(target, path.join(dir, 'link.webp'));
  assert.ok(resolvePictureFile(dir, 'sample.webp'));
  assert.equal(resolvePictureFile(dir, 'link.webp'), null);
  assert.equal(resolvePictureFile(dir, 'fake.png'), null);
  assert.equal(resolvePictureFile(dir, '../secret.webp'), null);
  let found = findThemeGalleryPicture({ dir, demo: false }, 'sample-one', 0);
  assert.equal(found.type, 'image/webp');
  assert.equal(findThemeGalleryPicture({ dir, demo: false }, 'sample-one', 5), null);
});

test('a symlinked manifest is refused by the picture lookup as well as by the reader', () => {
  let outside = makeTempDir('theme-gallery-outside-');
  let target = path.join(outside, 'catalog.json');
  fs.writeFileSync(target, JSON.stringify({ contract: 1, families: [], entries: [sampleEntry()] }));
  let dir = makeTempDir('theme-gallery-test-');
  fs.symlinkSync(target, path.join(dir, 'catalog.json'));
  fs.writeFileSync(path.join(dir, 'sample.webp'), WEBP_HEADER);
  assert.deepEqual(readThemeGallery({ dir, demo: false }).entries, []);
  assert.equal(findThemeGalleryPicture({ dir, demo: false }, 'sample-one', 0), null);
});
