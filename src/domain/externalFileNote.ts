import path from 'node:path';
import { COMMAND_OPEN_EXTERNAL_FILE, DocumentType } from '../constants';
import { normalizeDocumentType } from './documentType';
import { parseFrontmatter, setFrontmatterFields, yamlScalar, yamlString } from './frontmatter';
import {
  deriveContextName,
  deriveContextType,
  descendantOrSame,
  notePathsAreRelative,
  RELATIVE_PATHS_FIELD,
  replacePathPrefix,
  resolveNoteRemotePath,
  toNoteRemotePath,
} from './paths';
import { slugTitle } from './filename';

export interface ExternalFileNoteInput {
  contextName: string;
  contextType: string;
  date: string;
  documentType: DocumentType;
  originalFilename: string;
  provider: string;
  /** Relative to the remote root (see toNoteRemotePath). */
  remotePath: string;
  /** Relative to the remote root; empty for the root itself. */
  remoteFolder: string;
  shareLink: string;
  size: number;
  title: string;
  uploadFilename: string;
}

export function externalFileNoteFolder(rootFolder: string, documentType: string, documentTypes: string[]): string {
  return path.posix.join(rootFolder, normalizeDocumentType(documentType, documentTypes));
}

export function buildExternalFileNote(input: ExternalFileNoteInput, documentTypes: string[]): string {
  const title = slugTitle(input.title);
  const documentType = normalizeDocumentType(input.documentType, documentTypes);
  return `---
title: ${title}
type: external-file
status: active
document_type: ${yamlScalar(documentType)}
storage: external
storage_provider: ${input.provider}
storage_folder: ${yamlString(input.remoteFolder)}
remote_path: ${yamlString(input.remotePath)}
${RELATIVE_PATHS_FIELD}: true
share_link: ${input.shareLink === 'none' ? 'none' : yamlString(input.shareLink)}
original_filename: ${yamlString(input.originalFilename)}
upload_filename: ${yamlString(input.uploadFilename)}
file_size_bytes: ${input.size}
context_type: ${input.contextType}
context_name: ${yamlString(input.contextName)}
created: ${input.date}
updated: ${input.date}
---

# ${title}

Stored outside the vault.

${storageFolderLine(input.remoteFolder)}

## Open

\`\`\`meta-bind-button
label: Open External File
style: primary
action:
  type: command
  command: ${COMMAND_OPEN_EXTERNAL_FILE}
\`\`\`

## Summary

-
`;
}

export function updateExternalFileTextForFolderRename(
  text: string,
  oldPath: string,
  newPath: string,
  today: string,
  remoteRoot: string,
  contextTypes: string[],
): string {
  const fm = parseFrontmatter(text);
  if (fm.type !== 'external-file') return text;
  const { storage: oldStorage, remote: oldRemote } = noteFullPaths(fm, remoteRoot);
  const affected = (oldStorage && descendantOrSame(oldStorage, oldPath)) || (oldRemote && descendantOrSame(oldRemote, oldPath));
  if (!affected) return text;

  const newStorage = oldStorage ? movedPath(oldStorage, oldPath, newPath) : '';
  const newRemote = oldRemote ? movedPath(oldRemote, oldPath, newPath) : '';
  // An older note becomes relative too, when both its paths are inside the root; one outside it stays full.
  const root = remoteRoot.replace(/\/+$/g, '');
  const relative = Boolean(root) && [newStorage, newRemote].every((value) => !value || descendantOrSame(value, root));
  const stored = (value: string) => (relative ? toNoteRemotePath(value, root) : value);

  // Full paths anywhere in the note (links in the body, for example) are rewritten in place.
  let replaced = replacePathPrefix(text, oldPath, newPath);
  // The plugin's own storage folder line is written afresh from the same value as storage_folder, so it never
  // keeps a full path (and the root of whoever renamed the folder) or a fragment the replacement above changed.
  if (oldStorage) {
    replaced = replaced.replace(/^Storage folder: .*$/m, () => storageFolderLine(stored(newStorage)));
  }

  const updates = {
    updated: { value: today },
    ...(oldStorage ? { storage_folder: { value: stored(newStorage), quote: true } } : {}),
    ...(fm.remote_path ? { remote_path: { value: stored(newRemote), quote: true } } : {}),
    ...(!fm.remote_path && fm.proton_path ? { proton_path: { value: stored(newRemote), quote: true } } : {}),
    ...(relative ? { [RELATIVE_PATHS_FIELD]: { value: 'true', raw: true } } : {}),
    ...(newStorage ? {
      context_type: { value: deriveContextType(newStorage, remoteRoot, contextTypes) },
      context_name: { value: deriveContextName(newStorage, remoteRoot), quote: true },
    } : {}),
  };
  return setFrontmatterFields(replaced, updates);
}

/**
 * A note's storage folder and remote path as full paths on this computer. A relative note on a computer
 * without a remote root gets empty strings, so it matches no folder.
 */
export function noteFullPaths(fm: Record<string, string>, remoteRoot: string): { remote: string; storage: string } {
  const relative = notePathsAreRelative(fm);
  const storedRemote = fm.remote_path || fm.proton_path || '';
  return {
    storage: 'storage_folder' in fm ? resolveNoteRemotePath(fm.storage_folder, remoteRoot, relative) : '',
    remote: storedRemote ? resolveNoteRemotePath(storedRemote, remoteRoot, relative) : '',
  };
}

function movedPath(fullPath: string, oldPath: string, newPath: string): string {
  return descendantOrSame(fullPath, oldPath) ? newPath + fullPath.slice(oldPath.length) : fullPath;
}

/** The note body's storage folder line. A folder name with a backtick gets a longer code fence. */
function storageFolderLine(folder: string): string {
  if (!folder) return 'Storage folder: top folder';
  // A code span's fence must be longer than any run of backticks inside it.
  const longestRun = Math.max(0, ...(folder.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  return longestRun ? `Storage folder: ${fence} ${folder} ${fence}` : `Storage folder: \`${folder}\``;
}

export function markExternalFileTextMissing(
  text: string,
  folderOrFilePath: string,
  today: string,
  reason = 'External file not found',
  remoteRoot = '',
): string {
  const fm = parseFrontmatter(text);
  // Only the plugin's own notes: other notes may use storage_folder or status for something else.
  if (fm.type !== 'external-file') return text;
  const { storage, remote } = noteFullPaths(fm, remoteRoot);
  const affected = (storage && descendantOrSame(storage, folderOrFilePath)) ||
    (remote && descendantOrSame(remote, folderOrFilePath));
  if (!affected) return text;
  return setFrontmatterFields(text, {
    status: { value: 'missing' },
    updated: { value: today },
    missing_reason: { value: reason, quote: true },
  });
}
