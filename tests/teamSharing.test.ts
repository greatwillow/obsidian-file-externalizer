import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { markExternalFileTextMissing, updateExternalFileTextForFolderRename } from '../src/domain/externalFileNote';
import { parseFrontmatter } from '../src/domain/frontmatter';
import { resolveNoteRemotePath, toNoteRemotePath } from '../src/domain/paths';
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
  return { vault, provider, service: new FileExternalizerService(vault.app(), settings, provider) };
}

function relativeNote(remotePath: string, storageFolder = path.posix.dirname(remotePath)): string {
  return `---
title: Note
type: external-file
status: active
storage_folder: "${storageFolder === '.' ? '' : storageFolder}"
remote_path: "${remotePath}"
context_type: Projects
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

  assert.equal(resolveNoteRemotePath('Projects/Legal/a.pdf', root), `${root}/Projects/Legal/a.pdf`);
  assert.equal(resolveNoteRemotePath('', root), root);
  assert.equal(resolveNoteRemotePath(`${root}/Projects/a.pdf`, root), `${root}/Projects/a.pdf`);
  assert.equal(resolveNoteRemotePath('/older/root/a.pdf', root), '/older/root/a.pdf');
});

test('relative note paths work with rclone-style roots', () => {
  const rclone = 'team:Company Files';
  assert.equal(toNoteRemotePath(`${rclone}/Projects/a.pdf`, rclone), 'Projects/a.pdf');
  assert.equal(resolveNoteRemotePath('Projects/a.pdf', rclone), `${rclone}/Projects/a.pdf`);
  assert.equal(resolveNoteRemotePath(`${rclone}/Projects/a.pdf`, rclone), `${rclone}/Projects/a.pdf`);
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

    assert.deepEqual(await service.validateExternalFileNotes(), { found: 1, missing: 1, changed: 1, errors: 0 });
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
      await assert.rejects(service.openExternalFile(note, false, { forceRefresh: true }), /Not logged in/);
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
    vault.addNote('Old.md', relativeNote('/legacy/root/old.pdf', '/legacy/root'));
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      assert.deepEqual(await service.validateExternalFileNotes(), { found: 1, missing: 0, changed: 0, errors: 1 });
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
  assert.equal(resolveNoteRemotePath('Shared/plan.pdf', 'Shared'), 'Shared/Shared/plan.pdf');
  assert.equal(resolveNoteRemotePath('C:/Files/a.pdf', 'C:/Files'), 'C:/Files/a.pdf');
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
