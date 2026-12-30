import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultCacheRoot, resolveCacheRoot, vaultFolderName } from '../src/platform/cacheLocation';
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
    write(path.join(cache.cacheRoot(), 'a.pdf'), 'newer');
    write(path.join(oldRoot, 'a.pdf'), 'old, maybe edited');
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
    assert.deepEqual(await cache.adoptVaultCache(oldRoot, 'File Externalizer Cache'), { kept: 0, leftBehind: 1, moved: 0 });
    assert.equal(fs.readFileSync(path.join(elsewhere, 'precious.txt'), 'utf8'), 'precious');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
