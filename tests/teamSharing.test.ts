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
