/** Library folders are LABELS on asset records, never directories: moving an asset rewrites one
 * small JSON field and no media bytes. A folder exists when an asset names it (or names something
 * beneath it) or when it was created empty, which is the only thing <root>/folders.json keeps
 * (plus the folder of bundled demo items, whose own records are read-only). */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mediaError, storageError } from './media-errors.ts';

export const FOLDER_DEPTH = 4;
export const FOLDER_SEGMENT = 60;
const MAX_EXPLICIT = 500;
const invalidFolder = () => mediaError(400, 'editor_folder_invalid',
  `폴더 이름을 확인하세요. 한 단계는 1~${FOLDER_SEGMENT}자, 최대 ${FOLDER_DEPTH}단계이며 '/'로 시작하거나 '..'을 쓸 수 없습니다.`);

/** '' is the library root. Anything else is NFC, '/'-separated, without empty, '.', '..' or padded segments. */
export function normalizeFolder(input: unknown, allowRoot = true): string {
  if (input === undefined || input === null || input === '') { if (allowRoot) return ''; throw invalidFolder(); }
  if (typeof input !== 'string' || input.length > 400) throw invalidFolder();
  const text = input.normalize('NFC');
  if (/[\x00-\x1f\x7f\\]/.test(text) || text.startsWith('/') || text.endsWith('/')) throw invalidFolder();
  const parts = text.split('/');
  if (parts.length > FOLDER_DEPTH) throw invalidFolder();
  for (const p of parts) {
    if (!p || p !== p.trim() || p === '.' || p === '..' || [...p].length > FOLDER_SEGMENT) throw invalidFolder();
  }
  return parts.join('/');
}
/** A stored value is trusted only after the same check; a damaged one falls back to the root. */
export function storedFolder(value: unknown): string {
  try { return normalizeFolder(value); } catch { return ''; }
}
export const isWithin = (folder: string, parent: string) => folder === parent || folder.startsWith(`${parent}/`);
export const ancestors = (folder: string): string[] => {
  const parts = folder ? folder.split('/') : [];
  return parts.map((_p, i) => parts.slice(0, i + 1).join('/'));
};

export interface FolderFile { version: 1; folders: string[]; demo: Record<string, string> }
export function readFolderFile(root: string): FolderFile {
  const file = join(root, 'folders.json');
  const empty: FolderFile = { version: 1, folders: [], demo: {} };
  if (!existsSync(file)) return empty;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { return empty; }
  const row = raw as Partial<FolderFile> | null;
  const folders = Array.isArray(row?.folders) ? [...new Set(row.folders.map(storedFolder).filter(Boolean))].slice(0, MAX_EXPLICIT) : [];
  const demo: Record<string, string> = {};
  if (row?.demo && typeof row.demo === 'object') for (const [id, f] of Object.entries(row.demo)) {
    const folder = storedFolder(f); if (folder && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id)) demo[id] = folder;
  }
  return { version: 1, folders, demo };
}
export function writeFolderFile(root: string, next: FolderFile): void {
  if (next.folders.length > MAX_EXPLICIT) throw mediaError(409, 'editor_folder_limit', `폴더는 ${MAX_EXPLICIT}개까지 만들 수 있습니다. 쓰지 않는 폴더를 지운 뒤 다시 시도하세요.`);
  const file = join(root, 'folders.json'), tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ version: 1, folders: [...next.folders].sort(), demo: next.demo }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) { throw storageError(e); }
}
