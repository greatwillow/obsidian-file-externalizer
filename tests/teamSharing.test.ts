import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { markExternalFileTextMissing, updateExternalFileTextForFolderRename } from '../src/domain/externalFileNote';
import { parseFrontmatter } from '../src/domain/frontmatter';
import { notePathsAreRelative, resolveNoteRemotePath, safeRelativeRemotePath, toNoteRemotePath } from '../src/domain/paths';
import { isAuthError, isMissingRemotePathError } from '../src/providers/protonDriveCliProvider';
import { CacheService } from '../src/services/cacheService';
import { FileExternalizerService } from '../src/services/fileExternalizerService';
import { normalizeSettings } from '../src/settings';
import { FakeProvider, FakeVault } from './helpers/fakeObsidian';

const root = '/remote/files';
const contextTypes = ['Projects', 'Areas', 'General'];

function setup(remoteRoot = root, vault = new FakeVault(), provider = new FakeProvider()) {
  const settings = normalizeSettings({
    remoteRoot,
    cacheFolder: 'Cache',
    externalNotesFolder: 'External Files',
    documentTypes: ['Reference', 'Other'],
    contextTypes,
  });
  const cacheRoot = path.join(vault.basePath, 'Cache');
  return { vault, provider, service: new FileExternalizerService(vault.app(), settings, provider, { cacheRoot }) };
}

function relativeNote(remotePath: string, storageFolder = path.posix.dirname(remotePath), relative = true): string {
  return `---
title: Note
type: external-file
status: active
storage_folder: "${storageFolder === '.' ? '' : storageFolder}"
remote_path: "${remotePath}"
${relative ? 'paths_relative_to_remote_root: true\n' : ''}context_type: Projects
context_name: "Legal"
updated: 2026-09-01
---

# Note

Storage folder: \`${storageFolder}\`
`;
}

function cacheFile(vault: FakeVault, relative: string): string {
  return path.join(vault.basePath, 'Cache', relative);
}

// Paths stored in notes

test('note paths are stored relative to the remote root and resolved back', () => {
  assert.equal(toNoteRemotePath(`${root}/Projects/Legal/a.pdf`, root), 'Projects/Legal/a.pdf');
  assert.equal(toNoteRemotePath(root, root), '');
  assert.equal(toNoteRemotePath('/elsewhere/a.pdf', root), '/elsewhere/a.pdf');
  assert.equal(toNoteRemotePath('/x/a.pdf', ''), '/x/a.pdf');

  assert.equal(resolveNoteRemotePath('Projects/Legal/a.pdf', root, true), `${root}/Projects/Legal/a.pdf`);
  assert.equal(resolveNoteRemotePath('', root, true), root);
  assert.equal(resolveNoteRemotePath('Projects/a.pdf', '', true), '');
  // Older notes, without the marker: used exactly as written, whatever the root.
  assert.equal(resolveNoteRemotePath(`${root}/Projects/a.pdf`, root, false), `${root}/Projects/a.pdf`);
  assert.equal(resolveNoteRemotePath('/older/root/a.pdf', root, false), '/older/root/a.pdf');
  assert.equal(resolveNoteRemotePath('Shared/plan.pdf', 'Shared', false), 'Shared/plan.pdf');
});

test('relative note paths work with rclone-style roots', () => {
  const rclone = 'team:Company Files';
  assert.equal(toNoteRemotePath(`${rclone}/Projects/a.pdf`, rclone), 'Projects/a.pdf');
  assert.equal(resolveNoteRemotePath('Projects/a.pdf', rclone, true), `${rclone}/Projects/a.pdf`);
  // A relative path that happens to start with the root's text is still relative.
  assert.equal(resolveNoteRemotePath(`${rclone}/Projects/a.pdf`, rclone, true), `${rclone}/${rclone}/Projects/a.pdf`);
});

test('folder rename rewrites relative paths and the storage folder line, and leaves siblings alone', () => {
  const renamed = updateExternalFileTextForFolderRename(
    relativeNote('Projects/Legal/Reference/a.pdf'),
    `${root}/Projects/Legal`, `${root}/Projects/Contracts`, '2026-09-30', root, contextTypes,
  );
  const fm = parseFrontmatter(renamed);
  assert.equal(fm.remote_path, 'Projects/Contracts/Reference/a.pdf');
  assert.equal(fm.storage_folder, 'Projects/Contracts/Reference');
  assert.equal(fm.context_name, 'Contracts');
  assert.match(renamed, /^Storage folder: `Projects\/Contracts\/Reference`$/m);

  const sibling = relativeNote('Projects/Legal Ops/b.pdf');
  assert.equal(
    updateExternalFileTextForFolderRename(sibling, `${root}/Projects/Legal`, `${root}/Projects/X`, '2026-09-30', root, contextTypes),
    sibling,
  );
});

test('a file in the top folder keeps an empty storage folder and a readable body line', async () => {
  const { vault, service } = setup();
  const dir = fs.mkdtempSync(path.join(vault.basePath, '..', 'local-'));
  try {
    const local = path.join(dir, 'top.pdf');
    fs.writeFileSync(local, 'top');
    await service.registerFile({
      destinationFolder: root, documentType: 'Other', filePath: local, shareLink: false, title: 'Top', uploadFilename: '',
    });
    const text = vault.text('External Files/Other/Top.md');
    const fm = parseFrontmatter(text);
    assert.equal(fm.storage_folder, '');
    assert.equal(fm.remote_path, 'top.pdf');
    assert.match(text, /^Storage folder: top folder$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    vault.cleanup();
  }
});

test('markExternalFileTextMissing resolves relative paths against the root', () => {
  const input = relativeNote('Projects/Legal/a.pdf');
  const fm = parseFrontmatter(markExternalFileTextMissing(input, `${root}/Projects/Legal`, '2026-09-30', 'Gone', root));
  assert.equal(fm.status, 'missing');
  assert.equal(markExternalFileTextMissing(input, `${root}/Projects/Other`, '2026-09-30', 'Gone', root), input);
});

// Two computers sharing one vault

test('a note registered on one computer opens on another that reaches storage through a different root', async () => {
  const alice = setup('/alice/Shared');
  const bob = setup('/Users/bob/Drive/Shared');
  const dir = fs.mkdtempSync(path.join(alice.vault.basePath, '..', 'local-'));
  try {
    const local = path.join(dir, 'plan.pdf');
    fs.writeFileSync(local, 'plan-v1');
    await alice.service.registerFile({
      destinationFolder: '/alice/Shared/Projects/Acme', documentType: 'Other', filePath: local, shareLink: false, title: 'Plan', uploadFilename: '',
    });
    const noteText = alice.vault.text('External Files/Other/Plan.md');
    assert.equal(parseFrontmatter(noteText).remote_path, 'Projects/Acme/plan.pdf');

    // Bob pulls the note; his storage holds the same file under his own root.
    bob.provider.addRemoteFile('/Users/bob/Drive/Shared/Projects/Acme/plan.pdf', 'plan-v1');
    const note = bob.vault.addNote('External Files/Other/Plan.md', noteText);
    const opened = await bob.service.openExternalFile(note, false);
    assert.equal(opened.remotePath, '/Users/bob/Drive/Shared/Projects/Acme/plan.pdf');
    assert.equal(fs.readFileSync(opened.opened, 'utf8'), 'plan-v1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    alice.vault.cleanup();
    bob.vault.cleanup();
  }
});

test('rename, trash and validation find notes that hold relative paths', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Projects/Legal/a.pdf`, 'a');
    vault.addNote('A.md', relativeNote('Projects/Legal/a.pdf'));
    vault.addNote('B.md', relativeNote('Projects/Other/b.pdf'));

    assert.deepEqual(await service.validateExternalFileNotes(), { found: 1, missing: 1, changed: 1, errors: 0, needsRemoteRoot: 0 });
    assert.equal(parseFrontmatter(vault.text('B.md')).status, 'missing');

    assert.equal(await service.renameFolder(`${root}/Projects/Legal`, 'Contracts'), 1);
    assert.equal(parseFrontmatter(vault.text('A.md')).remote_path, 'Projects/Contracts/a.pdf');

    assert.equal(await service.trashFolder(`${root}/Projects/Contracts`), 1);
    assert.equal(parseFrontmatter(vault.text('A.md')).status, 'missing');
  } finally {
    vault.cleanup();
  }
});

// Cache freshness

test('opening a cached file checks storage and keeps the cache when nothing changed', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    const second = await service.openExternalFile(note, false);
    assert.equal(second.cacheHit, true);
    assert.equal(second.refreshed, false);
    assert.equal(provider.calls.filter((call) => call.startsWith('download')).length, 1);
  } finally {
    vault.cleanup();
  }
});

test('a newer version in storage replaces the cached copy', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(note, false);
    assert.equal(result.cacheHit, false);
    assert.equal(result.refreshed, true);
    assert.equal(result.keptLocalCopy, null);
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v2');
    const index = JSON.parse(fs.readFileSync(cacheFile(vault, '.cache-index.json'), 'utf8'));
    assert.equal(index[`${root}/a.pdf`].remoteTime, '2026-10-02T10:00:00.000Z');
  } finally {
    vault.cleanup();
  }
});

test('a locally edited cached copy is moved aside, not overwritten, when a newer version arrives', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);

    const cached = cacheFile(vault, 'a.pdf');
    fs.writeFileSync(cached, 'my edits');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(cached, later, later);

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(note, false);
    assert.ok(result.keptLocalCopy);
    assert.equal(path.dirname(result.keptLocalCopy), path.join(vault.basePath, 'Cache', 'Kept edits'));
    assert.match(path.basename(result.keptLocalCopy), /^a \(local copy \d{4}-\d{2}-\d{2} \d{4}\)\.pdf$/);
    assert.equal(fs.readFileSync(result.keptLocalCopy, 'utf8'), 'my edits');
    assert.equal(fs.readFileSync(cached, 'utf8'), 'v2');
  } finally {
    vault.cleanup();
  }
});

test('the cached copy is used when storage cannot be reached', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);

    provider.statError = () => new Error('Not logged in');
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const result = await service.openExternalFile(note, false);
      assert.equal(result.cacheHit, true);
      assert.equal(result.remoteCheckFailed, true);
      await assert.rejects(service.openExternalFile(note, false, { forceRefresh: true }), /signed out of storage/);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v1');
  } finally {
    vault.cleanup();
  }
});

test('forceRefresh downloads again even when the version is unchanged', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    const result = await service.openExternalFile(note, false, { forceRefresh: true });
    assert.equal(result.refreshed, true);
    assert.equal(result.keptLocalCopy, null);
    assert.equal(provider.calls.filter((call) => call.startsWith('download')).length, 2);
  } finally {
    vault.cleanup();
  }
});

// Fixes from the first review round

test('an edit saved right after caching, with no time gap, is still kept', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'v1 plus a quick edit');

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(note, false);
    assert.ok(result.keptLocalCopy);
    assert.equal(fs.readFileSync(result.keptLocalCopy, 'utf8'), 'v1 plus a quick edit');
  } finally {
    vault.cleanup();
  }
});

test('an edit saved while the newer version downloads is kept, not overwritten', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    provider.duringDownload = () => fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'saved during download');
    const result = await service.openExternalFile(note, false, { forceRefresh: true });
    assert.ok(result.keptLocalCopy);
    assert.equal(fs.readFileSync(result.keptLocalCopy, 'utf8'), 'saved during download');
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v2');
  } finally {
    vault.cleanup();
  }
});

test('a failed download of a newer version leaves the cached copy in place and opens it', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'edited');

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    provider.duringDownload = () => { throw new Error('connection reset'); };
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const result = await service.openExternalFile(note, false);
      assert.equal(result.cacheHit, true);
      assert.equal(result.refreshFailed, true);
      assert.equal(result.keptLocalCopy, null);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'edited');
    assert.equal(fs.existsSync(path.join(vault.basePath, 'Cache', 'Kept edits')), false);
  } finally {
    vault.cleanup();
  }
});

test('trashing a folder keeps the edited copies the plugin set aside', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Projects/Legal/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('Projects/Legal/a.pdf'));
    await service.openExternalFile(note, false);
    fs.writeFileSync(cacheFile(vault, 'Projects/Legal/a.pdf'), 'my edits');
    provider.addRemoteFile(`${root}/Projects/Legal/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const { keptLocalCopy } = await service.openExternalFile(note, false);
    assert.ok(keptLocalCopy);
    assert.ok(keptLocalCopy.startsWith(path.join(vault.basePath, 'Cache', 'Kept edits', 'Projects', 'Legal')));

    await service.trashFolder(`${root}/Projects/Legal`);
    assert.equal(fs.existsSync(cacheFile(vault, 'Projects/Legal/a.pdf')), false);
    assert.equal(fs.readFileSync(keptLocalCopy, 'utf8'), 'my edits');
  } finally {
    vault.cleanup();
  }
});

test('trashing a folder leaves notes that are not external-file notes alone', async () => {
  const { vault, service } = setup();
  try {
    const project = '---\ntype: project\nstatus: active\nstorage_folder: "Projects/Legal"\n---\n';
    vault.addNote('Project.md', project);
    vault.addNote('A.md', relativeNote('Projects/Legal/a.pdf'));
    assert.equal(await service.trashFolder(`${root}/Projects/Legal`), 1);
    assert.equal(vault.text('Project.md'), project);
  } finally {
    vault.cleanup();
  }
});

test('without a remote root, relative notes are skipped, not marked missing, and open explains why', async () => {
  const { vault, provider, service } = setup('');
  try {
    vault.addNote('A.md', relativeNote('Projects/Acme/plan.pdf'));
    provider.addRemoteFile('/legacy/root/old.pdf', 'old');
    vault.addNote('Old.md', relativeNote('/legacy/root/old.pdf', '/legacy/root', false));
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      assert.deepEqual(await service.validateExternalFileNotes(), { found: 1, missing: 0, changed: 0, errors: 1, needsRemoteRoot: 1 });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(parseFrontmatter(vault.text('A.md')).status, 'active');
    assert.equal(provider.calls.some((call) => call.includes('Projects/Acme')), false);
    await assert.rejects(service.openExternalFile(vault.addNote('B.md', relativeNote('x.pdf', '')), false), /Set Remote root/);
    await assert.rejects(service.trashFolder('/anything'), /remote root is not configured/);
    assert.equal(provider.calls.some((call) => call.startsWith('trash')), false);
  } finally {
    vault.cleanup();
  }
});

test('a root without a leading slash does not swallow a subfolder of the same name', () => {
  assert.equal(toNoteRemotePath('Shared/Shared/plan.pdf', 'Shared'), 'Shared/plan.pdf');
  assert.equal(resolveNoteRemotePath('Shared/plan.pdf', 'Shared', true), 'Shared/Shared/plan.pdf');
});

test('renaming a folder rewrites an older note\'s storage folder line as a relative path', () => {
  const older = `---
type: external-file
storage_folder: "${root}/Projects/Legal"
remote_path: "${root}/Projects/Legal/a.pdf"
---

Storage folder: \`${root}/Projects/Legal\`
`;
  const renamed = updateExternalFileTextForFolderRename(
    older, `${root}/Projects/Legal`, `${root}/Projects/Contracts`, '2026-09-30', root, contextTypes,
  );
  assert.match(renamed, /^Storage folder: `Projects\/Contracts`$/m);
  assert.equal(renamed.includes(root), false);
});

test('a version change under a second apart is still a newer version', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-01T10:00:00.500Z');
    assert.equal((await service.openExternalFile(note, false)).refreshed, true);
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v2');
  } finally {
    vault.cleanup();
  }
});

test('the version recorded is the one read before downloading, so a change during the download is fetched next time', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    provider.duringDownload = () => provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    const index = JSON.parse(fs.readFileSync(cacheFile(vault, '.cache-index.json'), 'utf8'));
    assert.equal(index[`${root}/a.pdf`].remoteTime, '2026-10-01T10:00:00.000Z');

    provider.duringDownload = null;
    assert.equal((await service.openExternalFile(note, false)).refreshed, true);
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v2');
  } finally {
    vault.cleanup();
  }
});

test('a file deleted from storage opens from the cache with a notice that says so', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    provider.files.delete(`${root}/a.pdf`);
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const result = await service.openExternalFile(note, false);
      assert.equal(result.cacheHit, true);
      assert.equal(result.remoteMissing, true);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    vault.cleanup();
  }
});

test('paths from notes cannot climb out of the cache or into the kept-edits folder', async () => {
  const { vault, provider, service } = setup();
  const outside = fs.mkdtempSync(path.join(vault.basePath, '..', 'outside-'));
  try {
    provider.addRemoteFile(`${root}/../../escape.pdf`, 'x');
    const climbing = await service.openExternalFile(vault.addNote('Up.md', relativeNote('../../escape.pdf', '')), false);
    assert.ok(climbing.opened.startsWith(path.join(vault.basePath, 'Cache') + path.sep));

    provider.addRemoteFile(`${root}/Kept edits/b.pdf`, 'y');
    const reserved = await service.openExternalFile(vault.addNote('K.md', relativeNote('Kept edits/b.pdf')), false);
    assert.equal(reserved.opened, path.join(vault.basePath, 'Cache', 'Kept edits (storage)', 'b.pdf'));

    // A symbolic link inside the cache that points elsewhere is refused.
    fs.mkdirSync(path.join(vault.basePath, 'Cache'), { recursive: true });
    fs.symlinkSync(outside, path.join(vault.basePath, 'Cache', 'Linked'));
    provider.addRemoteFile(`${root}/Linked/c.pdf`, 'z');
    await assert.rejects(service.openExternalFile(vault.addNote('L.md', relativeNote('Linked/c.pdf')), false), /outside the cache/);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    vault.cleanup();
  }
});

// Fixes from the second review round

test('a cache entry from before 0.4.0, with no baseline, is always kept before a refresh replaces it', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    // Rewrite the entry as 0.3.0 wrote it: no size, modified time or fingerprint, cached "now".
    const indexPath = cacheFile(vault, '.cache-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index[`${root}/a.pdf`] = { cachePath: 'a.pdf', remoteTime: '2026-10-01T10:00:00.000Z', cachedAt: new Date().toISOString() };
    fs.writeFileSync(indexPath, JSON.stringify(index));
    fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'quick note');

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(note, false);
    assert.ok(result.keptLocalCopy);
    assert.equal(fs.readFileSync(result.keptLocalCopy, 'utf8'), 'quick note');
  } finally {
    vault.cleanup();
  }
});

test('an edit of the same length with the same modified time is caught by the fingerprint', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    const cached = cacheFile(vault, 'a.pdf');
    fs.writeFileSync(cached, 'v9');
    // Make the recorded size and modified time match the edited file exactly, so only the fingerprint differs.
    const indexPath = cacheFile(vault, '.cache-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const stat = fs.statSync(cached);
    assert.equal(index[`${root}/a.pdf`].size, stat.size);
    index[`${root}/a.pdf`].mtimeMs = stat.mtimeMs;
    fs.writeFileSync(indexPath, JSON.stringify(index));

    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(note, false);
    assert.ok(result.keptLocalCopy);
    assert.equal(fs.readFileSync(result.keptLocalCopy, 'utf8'), 'v9');
  } finally {
    vault.cleanup();
  }
});

test('storage folders named like the plugin\'s own cache entries, in any letter case, get cache folders of their own', async () => {
  const { vault, provider, service } = setup();
  try {
    const opened = async (remote: string) => {
      provider.addRemoteFile(`${root}/${remote}`, remote);
      const note = vault.addNote(`${remote.replace(/\W/g, '_')}.md`, relativeNote(remote));
      return path.relative(path.join(vault.basePath, 'Cache'), (await service.openExternalFile(note, false)).opened);
    };
    assert.equal(await opened('kept edits/a.pdf'), path.join('kept edits (storage)', 'a.pdf'));
    assert.equal(await opened('KEPT EDITS/b.pdf'), path.join('KEPT EDITS (storage)', 'b.pdf'));
    assert.equal(await opened('Kept edits (storage)/c.pdf'), path.join('Kept edits (storage) (storage)', 'c.pdf'));
    assert.equal(await opened('.cache-index.json'), '.cache-index.json (storage)');
    // The index itself is still the plugin's.
    JSON.parse(fs.readFileSync(cacheFile(vault, '.cache-index.json'), 'utf8'));
  } finally {
    vault.cleanup();
  }
});

test('trashing a storage folder called "kept edits" leaves the kept edits alone', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'my edits');
    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const { keptLocalCopy } = await service.openExternalFile(note, false);
    assert.ok(keptLocalCopy);

    await service.trashFolder(`${root}/kept edits`);
    assert.equal(fs.readFileSync(keptLocalCopy, 'utf8'), 'my edits');
  } finally {
    vault.cleanup();
  }
});

test('new notes carry the relative-paths marker, and older notes without it are used exactly as written', async () => {
  const { vault, provider, service } = setup('Shared');
  const dir = fs.mkdtempSync(path.join(vault.basePath, '..', 'local-'));
  try {
    const local = path.join(dir, 'plan.pdf');
    fs.writeFileSync(local, 'plan');
    await service.registerFile({
      destinationFolder: 'Shared/Shared', documentType: 'Other', filePath: local, shareLink: false, title: 'Plan', uploadFilename: '',
    });
    const fm = parseFrontmatter(vault.text('External Files/Other/Plan.md'));
    assert.equal(fm.paths_relative_to_remote_root, 'true');
    assert.equal(fm.remote_path, 'Shared/plan.pdf');
    const opened = await service.openExternalFile(vault.addNote('Again.md', vault.text('External Files/Other/Plan.md')), false);
    assert.equal(opened.remotePath, 'Shared/Shared/plan.pdf');

    provider.addRemoteFile('Shared/old.pdf', 'old');
    const older = await service.openExternalFile(vault.addNote('Old.md', relativeNote('Shared/old.pdf', 'Shared', false)), false);
    assert.equal(older.remotePath, 'Shared/old.pdf');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    vault.cleanup();
  }
});

test('renaming an older note outside the root keeps its full paths and adds no marker', () => {
  const older = relativeNote('/elsewhere/Projects/a.pdf', '/elsewhere/Projects', false);
  const fm = parseFrontmatter(updateExternalFileTextForFolderRename(
    older, '/elsewhere/Projects', '/elsewhere/Areas', '2026-09-30', root, contextTypes,
  ));
  assert.equal(fm.remote_path, '/elsewhere/Areas/a.pdf');
  assert.equal(fm.paths_relative_to_remote_root, undefined);
});

test('a folder name with a backtick still gets a relative storage folder line', () => {
  const older = relativeNote(`${root}/Projects/Legal/a.pdf`, `${root}/Projects/Legal`, false);
  const renamed = updateExternalFileTextForFolderRename(
    older, `${root}/Projects/Legal`, `${root}/Projects/Le\`gal`, '2026-09-30', root, contextTypes,
  );
  assert.match(renamed, /^Storage folder: `` Projects\/Le`gal ``$/m);
  assert.equal(renamed.includes(root), false);
});

test('a storage path containing "404" or "not found" does not make a sign-in or connection error look like a missing file', () => {
  const wrapped = (stderr: string) => Object.assign(
    new Error(`/Users/someone/bin/proton-drive filesystem info /my-files/Case 404/Not found yet/a.pdf --json failed\nstderr: ${stderr}`),
    { stderr },
  );
  assert.equal(isMissingRemotePathError(wrapped('Not logged in')), false);
  assert.equal(isMissingRemotePathError(wrapped('connect ECONNREFUSED')), false);
  assert.equal(isMissingRemotePathError(wrapped('Error: item not found')), true);
});

test('a version storage did not report is never taken as the same version', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '');
    const second = await service.openExternalFile(note, false);
    assert.equal(second.cacheHit, false);
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'v2');
    assert.equal(second.keptLocalCopy, null);
  } finally {
    vault.cleanup();
  }
});

test('two opens of the same file at once never keep a copy nobody edited', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const results = await Promise.all([
      service.openExternalFile(note, false, { forceRefresh: true }),
      service.openExternalFile(note, false, { forceRefresh: true }),
    ]);
    assert.deepEqual(results.map((result) => result.keptLocalCopy), [null, null]);
    assert.equal(fs.existsSync(path.join(vault.basePath, 'Cache', 'Kept edits')), false);
  } finally {
    vault.cleanup();
  }
});

test('the cache maps only the root itself away, not a sibling folder that shares its start', () => {
  assert.equal(safeRelativeRemotePath('/my-files/Team/a.pdf', '/my-files/Team'), 'a.pdf');
  assert.equal(safeRelativeRemotePath('/my-files/Team Archive/a.pdf', '/my-files/Team'), 'my-files/Team Archive/a.pdf');
});

test('registering refuses before uploading when the cache path would leave the cache folder', async () => {
  const { vault, provider, service } = setup();
  const outside = fs.mkdtempSync(path.join(vault.basePath, '..', 'outside-'));
  const dir = fs.mkdtempSync(path.join(vault.basePath, '..', 'local-'));
  try {
    fs.mkdirSync(path.join(vault.basePath, 'Cache'), { recursive: true });
    fs.writeFileSync(cacheFile(vault, '.file-externalizer-cache'), '');
    fs.symlinkSync(outside, path.join(vault.basePath, 'Cache', 'Projects'));
    const local = path.join(dir, 'a.pdf');
    fs.writeFileSync(local, 'a');
    await assert.rejects(service.registerFile({
      destinationFolder: `${root}/Projects`, documentType: 'Other', filePath: local, shareLink: false, title: 'A', uploadFilename: '',
    }), /outside the cache/);
    assert.equal(provider.calls.some((call) => call.startsWith('upload')), false);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    vault.cleanup();
  }
});

test('a cache index that is a link to another file is refused, not written through', async () => {
  const { vault, provider, service } = setup();
  const outside = fs.mkdtempSync(path.join(vault.basePath, '..', 'outside-'));
  try {
    const target = path.join(outside, 'precious.txt');
    fs.writeFileSync(target, 'precious');
    fs.mkdirSync(path.join(vault.basePath, 'Cache'), { recursive: true });
    fs.writeFileSync(cacheFile(vault, '.file-externalizer-cache'), '');
    fs.symlinkSync(target, cacheFile(vault, '.cache-index.json'));
    provider.addRemoteFile(`${root}/a.pdf`, 'v1');
    await assert.rejects(service.openExternalFile(vault.addNote('A.md', relativeNote('a.pdf', '')), false), /outside the cache|through a link/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'precious');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    vault.cleanup();
  }
});

// Fixes from the third review round

test('trashing a folder never touches files an older version cached for a different folder at the same place', async () => {
  const { vault, service } = setup();
  try {
    // 0.3.0 cached the storage folder "Kept edits (storage)" at that literal name; 0.4.0 maps "Kept edits" there.
    const legacy = cacheFile(vault, path.join('Kept edits (storage)', 'notes.pdf'));
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, 'annotated');
    fs.writeFileSync(cacheFile(vault, '.cache-index.json'), JSON.stringify({
      [`${root}/Kept edits (storage)/notes.pdf`]: {
        cachePath: path.join('Kept edits (storage)', 'notes.pdf'), remoteTime: 't', cachedAt: '2026-01-01T00:00:00Z',
      },
    }));
    await service.trashFolder(`${root}/Kept edits`);
    assert.equal(fs.readFileSync(legacy, 'utf8'), 'annotated');
  } finally {
    vault.cleanup();
  }
});

test('trashing a folder deletes unedited cached copies, keeps edited ones and leaves files it does not own', async () => {
  const { vault, provider, service } = setup();
  try {
    for (const name of ['clean.pdf', 'edited.pdf']) {
      provider.addRemoteFile(`${root}/Legal/${name}`, name, '2026-10-01T10:00:00.000Z');
      await service.openExternalFile(vault.addNote(`${name}.md`, relativeNote(`Legal/${name}`)), false);
    }
    fs.writeFileSync(cacheFile(vault, 'Legal/edited.pdf'), 'my notes');
    fs.writeFileSync(cacheFile(vault, 'Legal/stray.txt'), 'not the plugin\'s');

    await service.trashFolder(`${root}/Legal`);
    assert.equal(fs.existsSync(cacheFile(vault, 'Legal/clean.pdf')), false);
    assert.equal(fs.existsSync(cacheFile(vault, 'Legal/edited.pdf')), false);
    assert.equal(fs.readFileSync(cacheFile(vault, 'Legal/stray.txt'), 'utf8'), 'not the plugin\'s');
    const kept = fs.readdirSync(cacheFile(vault, 'Kept edits/Legal'));
    assert.equal(kept.length, 1);
    assert.match(kept[0], /^edited \(local copy .+\)\.pdf$/);
  } finally {
    vault.cleanup();
  }
});

test('renaming a folder moves cached copies with their baseline, so an unedited copy still refreshes without a kept copy', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Legal/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    await service.openExternalFile(vault.addNote('A.md', relativeNote('Legal/a.pdf')), false);
    await service.renameFolder(`${root}/Legal`, 'Contracts');
    provider.addRemoteFile(`${root}/Contracts/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    const result = await service.openExternalFile(vault.addNote('B.md', relativeNote('Contracts/a.pdf')), false);
    assert.equal(result.keptLocalCopy, null);
    assert.equal(fs.readFileSync(cacheFile(vault, 'Contracts/a.pdf'), 'utf8'), 'v2');
  } finally {
    vault.cleanup();
  }
});

test('a refresh never replaces a file that appears at the cache path after the old one was moved aside', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fe-replace-'));
  try {
    const cache = new CacheService(path.join(tmp, 'cache'), root);
    const cachePath = cache.cachePathForRemote(`${root}/a.pdf`);
    const tempDir = cache.makeTempDir();
    const downloaded = path.join(tempDir, 'a.pdf');
    fs.writeFileSync(downloaded, 'v2');
    // An editor saved by writing a new file at the path: nothing the plugin recorded.
    fs.writeFileSync(cachePath, 'saved by the editor');
    const kept = await cache.replace(`${root}/a.pdf`, cachePath, downloaded, tempDir);
    assert.ok(kept);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'saved by the editor');
    assert.equal(fs.readFileSync(cachePath, 'utf8'), 'v2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a failed forced refresh reports only the kind of failure, never the tool or storage path', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Private/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('Private/a.pdf'));
    await service.openExternalFile(note, false);
    provider.statError = (remotePath) => new Error(`/Users/someone/bin/tool info ${remotePath} failed: Not logged in`);
    await assert.rejects(service.openExternalFile(note, false, { forceRefresh: true }), (error: Error) => {
      assert.equal(error.message.includes('Private'), false);
      assert.equal(error.message.includes('/Users/'), false);
      return true;
    });
  } finally {
    vault.cleanup();
  }
});

test('the cache index is written through a fresh temporary file and leaves none behind', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1');
    await service.openExternalFile(vault.addNote('A.md', relativeNote('a.pdf', '')), false);
    const names = fs.readdirSync(path.join(vault.basePath, 'Cache'));
    assert.deepEqual(names.filter((name) => name.startsWith('.cache-index.json')), ['.cache-index.json']);
    assert.equal(names.some((name) => name.startsWith('.download-')), false);
  } finally {
    vault.cleanup();
  }
});

test('a CLI failure with no output of its own is never read as a missing file', () => {
  const silent = Object.assign(new Error('/Users/someone/bin/proton-drive filesystem info /my-files/Case 404/a.pdf --json failed'), { fromCli: true });
  assert.equal(isMissingRemotePathError(silent), false);
  assert.equal(isAuthError(silent), false);
});

test('folder names that contain sign-in words never make a missing file look like a sign-in problem', () => {
  for (const folder of ['Login screens', 'Design inspiration', 'Authentication docs']) {
    const error = Object.assign(new Error('failed'), { fromCli: true, stderr: `Error: /my-files/${folder}/a.pdf not found` });
    assert.equal(isAuthError(error), false, folder);
    assert.equal(isMissingRemotePathError(error), true, folder);
  }
});

test('the relative-paths marker is read in any spelling YAML treats as true', () => {
  const marked = (value: string) => relativeNote('a.pdf', '').replace('paths_relative_to_remote_root: true', `paths_relative_to_remote_root: ${value}`);
  for (const value of ['true', 'True', 'TRUE']) {
    assert.equal(notePathsAreRelative(parseFrontmatter(marked(value))), true, value);
  }
});

test('a folder name with a run of backticks gets a code fence longer than the run', () => {
  const older = relativeNote(`${root}/Projects/Legal/a.pdf`, `${root}/Projects/Legal`, false);
  const renamed = updateExternalFileTextForFolderRename(
    older, `${root}/Projects/Legal`, `${root}/Projects/Le\`\`gal`, '2026-09-30', root, contextTypes,
  );
  assert.match(renamed, /^Storage folder: ``` Projects\/Le``gal ```$/m);
});

test('an edited file moved aside for a refresh survives when keeping it fails', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('a.pdf', ''));
    await service.openExternalFile(note, false);
    fs.writeFileSync(cacheFile(vault, 'a.pdf'), 'my notes');
    // A plain file where the kept-edits folder should be makes keeping the copy fail.
    fs.writeFileSync(cacheFile(vault, 'Kept edits'), 'in the way');
    provider.addRemoteFile(`${root}/a.pdf`, 'v2', '2026-10-02T10:00:00.000Z');
    await assert.rejects(service.openExternalFile(note, false));
    assert.equal(fs.readFileSync(cacheFile(vault, 'a.pdf'), 'utf8'), 'my notes');
  } finally {
    vault.cleanup();
  }
});

// Fixes from the fourth review round

test('a refresh records the fingerprint of the download, not of what is at the cache path afterwards', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    await service.openExternalFile(vault.addNote('A.md', relativeNote('a.pdf', '')), false);
    const index = JSON.parse(fs.readFileSync(cacheFile(vault, '.cache-index.json'), 'utf8'));
    const expected = createHash('sha256').update('v1').digest('hex');
    assert.equal(index[`${root}/a.pdf`].sha256, expected);
  } finally {
    vault.cleanup();
  }
});

test('renaming a folder when only its letter case changes moves the cached files', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Legal/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    await service.openExternalFile(vault.addNote('A.md', relativeNote('Legal/a.pdf')), false);
    await service.renameFolder(`${root}/Legal`, 'legal');
    const index = JSON.parse(fs.readFileSync(cacheFile(vault, '.cache-index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index), [`${root}/legal/a.pdf`]);
    assert.equal(fs.readFileSync(path.join(vault.basePath, 'Cache', index[`${root}/legal/a.pdf`].cachePath), 'utf8'), 'v1');
  } finally {
    vault.cleanup();
  }
});

test('a folder trashed in storage still marks its notes missing when clearing the cache fails', async () => {
  const { vault, provider, service } = setup();
  try {
    provider.addRemoteFile(`${root}/Legal/a.pdf`, 'v1', '2026-10-01T10:00:00.000Z');
    const note = vault.addNote('A.md', relativeNote('Legal/a.pdf'));
    await service.openExternalFile(note, false);
    // An index entry pointing outside the cache makes the cleanup refuse.
    const indexPath = cacheFile(vault, '.cache-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index[`${root}/Legal/a.pdf`].cachePath = path.join('..', '..', 'elsewhere.pdf');
    fs.writeFileSync(indexPath, JSON.stringify(index));
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      assert.equal(await service.trashFolder(`${root}/Legal`), 1);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(parseFrontmatter(vault.text('A.md')).status, 'missing');
  } finally {
    vault.cleanup();
  }
});
