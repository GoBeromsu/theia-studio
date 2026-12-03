// Video data folder layout (<data_root>/<video_id>/) and the engine-owned files in it:
//   cards/<card>/...            files the cards write (relative paths in card-output/1)
//   blobs/<sha256><ext>         immutable copy of every passed output, so a restored attempt (C5 delete_reupload
//                               decline) still points at the bytes it hashed; consumers read inputs from here
//   video-brief.md              read-only brief (C8)
//   engine/card-done/<card>.json  card-level completion marker for restart recovery (C5, next to the C9 .done files)
//   engine/inputs/<attempt>.json  the role sha256s, selections and settings an attempt received (input digest parts)
import { constants, createReadStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "@studio/contracts/canonical";

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Writes atomically (tmp + rename). */
export async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

let tmpSeq = 0;

export const writeCanonical = (path: string, value: unknown): Promise<void> => writeAtomic(path, canonicalJson(value));

export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Resolves a card-output RelPath inside the video folder; null when it escapes it. */
export function resolveInside(videoDir: string, rel: string): string | null {
  if (isAbsolute(rel)) return null;
  const abs = resolve(videoDir, rel);
  return abs.startsWith(resolve(videoDir) + sep) ? abs : null;
}

/** Path relative to the video folder when the absolute path is inside it, else null. */
export function relativeInside(videoDir: string, abs: string): string | null {
  const rel = relative(resolve(videoDir), resolve(abs));
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

export const blobRel = (sha256: string, originalPath: string): string => `blobs/${sha256}${extname(originalPath)}`;

/** Copies a verified output file into the content-addressed blob store (APFS clone when possible). */
export async function storeBlob(videoDir: string, src: string, sha256: string): Promise<string> {
  const rel = blobRel(sha256, src);
  const dst = join(videoDir, rel);
  if (!existsSync(dst)) {
    await mkdir(dirname(dst), { recursive: true });
    const tmp = `${dst}.${process.pid}.tmp`;
    await copyFile(src, tmp, constants.COPYFILE_FICLONE);
    await chmod(tmp, 0o444);
    await rename(tmp, dst);
  }
  return rel;
}

/** Writes a file the worker may read but should not edit (0444); replaces an older copy. */
export async function writeReadOnly(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  await writeFile(tmp, data, { mode: 0o444 });
  await rename(tmp, path);
}

export const cardDoneMarkerPath = (videoDir: string, card: string): string => join(videoDir, "engine", "card-done", `${card}.json`);
export const attemptInputsPath = (videoDir: string, attemptId: string): string => join(videoDir, "engine", "inputs", `${attemptId}.json`);
export const briefPath = (videoDir: string): string => join(videoDir, "video-brief.md");
/**
 * A worker call's cwd and sandbox writeRoot: outside the video folder, which is the call's read root. The worker
 * adapters refuse a read root that overlaps the write root (a read root is not writable, so the two must be
 * disjoint), and every card answers through structured output, so the scratch folder holds nothing the card reads.
 */
export const workerCwd = (dataRoot: string, videoId: string, card: string, phase: "work" | "verify"): string => join(dataRoot, "workers", videoId, "cards", card, phase);
