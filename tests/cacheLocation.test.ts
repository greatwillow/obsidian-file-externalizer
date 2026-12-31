import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultCacheRoot, findRenamedVaultFolder, resolveCacheRoot, vaultFolderName } from '../src/platform/cacheLocation';
import { CacheService } from '../src/services/cacheService';

const vault = { id: '0123456789abcdef', name: 'Company', path: '/Users/someone/repos/company-knowledge' };

test('the default cache is in each system\'s folder for app data, never in the vault', () => {
  assert.equal(
    defaultCacheRoot(vault, 'darwin', {}, '/Users/someone'),
    '/Users/someone/Library/Application Support/obsidian-file-externalizer/Company 01234567',
  );
  assert.equal(
    defaultCacheRoot(vault, 'win32', { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' }, 'C:\\Users\\someone'),
    'C:\\Users\\someone\\AppData\\Local\\obsidian-file-externalizer\\Company 01234567',
  );
  assert.equal(
    defaultCacheRoot(vault, 'win32', {}, 'C:\\Users\\someone'),
    'C:\\Users\\someone\\AppData\\Local\\obsidian-file-externalizer\\Company 01234567',
  );
  assert.equal(
    defaultCacheRoot(vault, 'linux', {}, '/home/someone'),
    '/home/someone/.local/share/obsidian-file-externalizer/Company 01234567',
  );
  assert.equal(
    defaultCacheRoot(vault, 'linux', { XDG_DATA_HOME: '/data' }, '/home/someone'),
    '/data/obsidian-file-externalizer/Company 01234567',
  );
});

test('two vaults with the same name get different cache folders, and odd names are made safe', () => {
  assert.notEqual(vaultFolderName(vault), vaultFolderName({ ...vault, id: 'ffffffff00000000' }));
  assert.equal(vaultFolderName({ ...vault, name: 'a/b:c. ' }), 'a_b_c 01234567');
  assert.match(vaultFolderName({ ...vault, id: '' }), /^Company [0-9a-f]{8}$/);
});

test('a cache location chosen on a computer must be a full path outside the vault', () => {
  assert.equal(resolveCacheRoot('~/Big Disk/Cache', vault, '/Users/someone'), '/Users/someone/Big Disk/Cache');
  assert.equal(resolveCacheRoot('/Volumes/Big/Cache', vault), '/Volumes/Big/Cache');
  assert.throws(() => resolveCacheRoot('Cache', vault), /full path/);
  assert.throws(() => resolveCacheRoot(`${vault.path}/Cache`, vault), /outside the vault/);
  assert.throws(() => resolveCacheRoot('/Users/someone/repos', vault), /outside the vault/);
});

function tempDirs() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fe-move-'));
  const vaultPath = path.join(tmp, 'vault');
  const oldRoot = path.join(vaultPath, 'File Externalizer Cache');
  fs.mkdirSync(oldRoot, { recursive: true });
  return { tmp, oldRoot, cache: new CacheService(path.join(tmp, 'app-data'), '/remote') };
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('an old cache in the vault moves out with its index entries and kept edits, and the old folder goes', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(oldRoot, 'Legal', 'a.pdf'), 'a');
    write(path.join(oldRoot, 'Kept edits', 'b (local copy 2026-12-01 0900).pdf'), 'my notes');
    write(path.join(oldRoot, '.cache-index.json'), JSON.stringify({
      '/remote/Legal/a.pdf': { cachePath: path.join('File Externalizer Cache', 'Legal', 'a.pdf'), remoteTime: 't1', cachedAt: 'x' },
    }));
    const moved = await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache');
    assert.deepEqual(moved, { kept: 0, leftBehind: 0, moved: 2 });
    assert.equal(fs.readFileSync(path.join(cache.cacheRoot(), 'Legal', 'a.pdf'), 'utf8'), 'a');
    assert.equal(fs.readFileSync(path.join(cache.keptEditsRoot(), 'b (local copy 2026-12-01 0900).pdf'), 'utf8'), 'my notes');
    assert.equal(cache.readIndex()['/remote/Legal/a.pdf'].cachePath, path.join('Legal', 'a.pdf'));
    assert.equal(fs.existsSync(oldRoot), false);
    assert.equal(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a file that would land on one already in the new cache goes to Kept edits, and links stay behind', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(cache.cacheRoot(), '.file-externalizer-cache'), '');
    write(path.join(cache.cacheRoot(), 'a.pdf'), 'newer');
    write(path.join(oldRoot, 'a.pdf'), 'old, maybe edited');
    write(path.join(oldRoot, '.cache-index.json'), JSON.stringify({
      '/remote/a.pdf': { cachePath: path.join('File Externalizer Cache', 'a.pdf'), remoteTime: 't1', cachedAt: 'x' },
    }));
    fs.symlinkSync(tmp, path.join(oldRoot, 'link'));
    const moved = await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache');
    assert.deepEqual(moved, { kept: 1, leftBehind: 1, moved: 0 });
    assert.equal(fs.readFileSync(path.join(cache.cacheRoot(), 'a.pdf'), 'utf8'), 'newer');
    const kept = fs.readdirSync(cache.keptEditsRoot());
    assert.equal(fs.readFileSync(path.join(cache.keptEditsRoot(), kept[0]), 'utf8'), 'old, maybe edited');
    assert.equal(fs.lstatSync(path.join(oldRoot, 'link')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an old cache folder that is itself a link is never followed', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    const elsewhere = path.join(tmp, 'elsewhere');
    write(path.join(elsewhere, 'precious.txt'), 'precious');
    fs.rmSync(oldRoot, { recursive: true });
    fs.symlinkSync(elsewhere, oldRoot);
    assert.deepEqual(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), { kept: 0, leftBehind: 0, moved: 0 });
    assert.equal(fs.readFileSync(path.join(elsewhere, 'precious.txt'), 'utf8'), 'precious');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('only files the old index records, and old kept edits, leave the vault: notes sharing the folder stay', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(oldRoot, 'a.pdf'), 'cached');
    write(path.join(oldRoot, 'Meeting notes.md'), 'a note');
    write(path.join(oldRoot, '.cache-index.json.pdf'), 'a cached file named like the index');
    write(path.join(oldRoot, '.cache-index.json'), JSON.stringify({
      '/remote/a.pdf': { cachePath: path.join('File Externalizer Cache', 'a.pdf'), remoteTime: 't1', cachedAt: 'x', size: 6, mtimeMs: 1, sha256: 'x' },
    }));
    const moved = await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache');
    assert.deepEqual(moved, { kept: 0, leftBehind: 2, moved: 1 });
    assert.equal(fs.readFileSync(path.join(oldRoot, 'Meeting notes.md'), 'utf8'), 'a note');
    assert.equal(fs.readFileSync(path.join(oldRoot, '.cache-index.json.pdf'), 'utf8'), 'a cached file named like the index');
    // The moved entry has no baseline: nothing from the vault can vouch that the file is unedited.
    const entry = cache.readIndex()['/remote/a.pdf'];
    assert.equal(entry.sha256, undefined);
    assert.equal(await cache.editedSinceRecorded('/remote/a.pdf', path.join(cache.cacheRoot(), 'a.pdf')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the old cache setting is never the vault, Obsidian\'s or git\'s folder, or the notes folder', async () => {
  const { legacyCacheFolder } = await import('../src/services/fileExternalizerService');
  assert.equal(legacyCacheFolder('File Externalizer Cache', 'External Files'), 'File Externalizer Cache');
  assert.equal(legacyCacheFolder('/Caches/Files/', 'External Files'), 'Caches/Files');
  for (const bad of ['', '.', '/', '..\\Shared', 'a/../..', '.obsidian/cache', '.git', 'External Files', 'External Files/Cache']) {
    assert.equal(legacyCacheFolder(bad, 'External Files'), null, bad);
  }
  assert.equal(legacyCacheFolder('Stuff', 'Stuff/External Files'), null);
});

test('a cache location that already holds files the plugin did not put there is refused', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fe-claim-'));
  try {
    write(path.join(tmp, 'other', 'precious.txt'), 'precious');
    const cache = new CacheService(path.join(tmp, 'other'), '/remote');
    assert.throws(() => cache.makeTempDir(), /already holds other files/);
    const fresh = new CacheService(path.join(tmp, 'fresh'), '/remote');
    fresh.makeTempDir();
    assert.equal(fs.existsSync(path.join(tmp, 'fresh', '.file-externalizer-cache')), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(tmp, 'fresh')).mode & 0o077, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a renamed vault keeps using its cache folder, found by the vault id', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fe-rename-'));
  try {
    const old = path.join(tmp, 'Company 01234567');
    fs.mkdirSync(old);
    assert.equal(findRenamedVaultFolder(path.join(tmp, 'Renamed 01234567'), { ...vault, name: 'Renamed' }), old);
    assert.equal(findRenamedVaultFolder(path.join(tmp, 'Other ffffffff'), { ...vault, id: 'ffffffff99' }), path.join(tmp, 'Other ffffffff'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a folder without a readable plugin index is never moved, and an unrelated index-named file stays', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(oldRoot, '.cache-index.json'), 'not the plugin\'s');
    write(path.join(oldRoot, 'Kept edits', 'linked from a note.pdf'), 'attachment');
    assert.deepEqual(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), { kept: 0, leftBehind: 0, moved: 0 });
    assert.equal(fs.readFileSync(path.join(oldRoot, '.cache-index.json'), 'utf8'), 'not the plugin\'s');
    assert.equal(fs.existsSync(path.join(oldRoot, 'Kept edits', 'linked from a note.pdf')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a cached file from a storage folder named "Kept edits" moves to its cache place, not to kept edits', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(oldRoot, 'Kept edits', 'plan.pdf'), 'cached');
    write(path.join(oldRoot, '.cache-index.json'), JSON.stringify({
      '/remote/Kept edits/plan.pdf': { cachePath: path.join('File Externalizer Cache', 'Kept edits', 'plan.pdf'), remoteTime: 't', cachedAt: 'x' },
    }));
    await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache');
    const expected = cache.cachePathForRemote('/remote/Kept edits/plan.pdf');
    assert.equal(fs.readFileSync(expected, 'utf8'), 'cached');
    assert.equal(cache.readIndex()['/remote/Kept edits/plan.pdf'].cachePath, path.relative(cache.cacheRoot(), expected));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('after a move with leftovers, the old index is gone so the move never runs again', async () => {
  const { tmp, oldRoot, cache } = tempDirs();
  try {
    write(path.join(oldRoot, 'a.pdf'), 'cached');
    write(path.join(oldRoot, 'note.md'), 'stays');
    write(path.join(oldRoot, '.cache-index.json'), JSON.stringify({
      '/remote/a.pdf': { cachePath: path.join('File Externalizer Cache', 'a.pdf'), remoteTime: 't', cachedAt: 'x' },
    }));
    assert.deepEqual(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), { kept: 0, leftBehind: 1, moved: 1 });
    assert.equal(fs.existsSync(path.join(oldRoot, '.cache-index.json')), false);
    write(path.join(oldRoot, 'a.pdf'), 'a new file the user put there');
    assert.deepEqual(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), { kept: 0, leftBehind: 0, moved: 0 });
    assert.equal(fs.existsSync(path.join(oldRoot, 'a.pdf')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an existing empty folder chosen for the cache is made private, and system files do not count', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fe-claim-'));
  try {
    const chosen = path.join(tmp, 'chosen');
    fs.mkdirSync(chosen, { mode: 0o755 });
    fs.writeFileSync(path.join(chosen, '.DS_Store'), '');
    new CacheService(chosen, '/remote').makeTempDir();
    if (process.platform !== 'win32') assert.equal(fs.statSync(chosen).mode & 0o077, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
