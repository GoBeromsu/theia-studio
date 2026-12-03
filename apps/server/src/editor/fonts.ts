import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { CAPTION_DEFAULT_FAMILY, fontChain, tableWidth, type CaptionFontInfo, type CaptionFontMetrics, type CaptionMeasure } from '../../../../contracts/editor-captions.ts';
import { HttpError } from '@studio/engine';
import { mediaError, safeId, sendEditorFile } from './media-tools.ts';

/** Cutroom font library: the bundled open-licence families (apps/server/fonts, listed in fonts.json)
 * plus the fonts the owner uploads under <root>/fonts.
 *
 * Measuring. Widths come from the font file itself: parseFont reads cmap + hmtx and keeps one
 * advance per code point (as ranges). A string's width is the sum of its advances scaled by
 * px / unitsPerEm (contracts tableWidth). The caption renderer (libass through FFmpeg's `ass`
 * filter) shapes with kerning off and FreeType unhinted, so it lays glyphs out on the same advances;
 * measured against rendered frames the ink box is within 2 px of the prediction at 1080p (the
 * difference is side bearings, the outline and anti-aliasing; contextual alternates of Inter and
 * Pretendard can move a glyph by under a pixel). Characters no bundled font has are drawn by
 * libass' system fallback and counted as 1 em (wide) or 0.6 em. */
export const FONT_MAX_BYTES = 20 * 1024 * 1024;
const BUNDLED = fileURLToPath(new URL('../../fonts/', import.meta.url));

export interface FontFile extends CaptionFontInfo {
  /** Absolute path of the file FFmpeg reads. */
  path: string;
  format: 'ttf' | 'otf';
  bundled: boolean;
  licence: string;
  scripts: string[];
  /** PostScript name: how libass is told to pick exactly this file. */
  psName: string;
  bytes: number;
  /** sha256 of the file (hex). */
  sha256: string;
}
export interface ParsedFont { family: string; subfamily: string; psName: string; weight: number; format: 'ttf' | 'otf'; glyphs: number; scripts: string[]; metrics: CaptionFontMetrics }

const tooLarge = () => mediaError(413, 'editor_font_too_large', '글꼴 파일이 20 MB를 넘습니다. 필요한 굵기 하나만 담긴 파일을 올리세요.');
const uploadType = () => mediaError(415, 'editor_upload_type', '글꼴 파일을 application/octet-stream 형식으로 보내세요.');
const invalid = (why: string) => mediaError(422, 'editor_font_invalid', `글꼴 파일을 읽을 수 없습니다 (${why}). TTF 또는 OTF 파일을 선택하세요.`);
/** Reads one TrueType / OpenType (CFF) font. Throws editor_font_invalid on anything else. */
export function parseFont(buf: Buffer): ParsedFont {
  if (buf.length < 12) throw invalid('파일이 너무 작음');
  const magic = buf.readUInt32BE(0);
  const format = magic === 0x00010000 || magic === 0x74727565 ? 'ttf' : magic === 0x4f54544f ? 'otf' : null;
  if (!format) throw invalid(magic === 0x74746366 ? '글꼴 모음(TTC)은 지원하지 않음' : magic === 0x774f4646 || magic === 0x774f4632 ? 'WOFF는 지원하지 않음' : '글꼴 서명이 아님');
  const count = buf.readUInt16BE(4);
  if (count < 4 || count > 200 || 12 + count * 16 > buf.length) throw invalid('표 목록 손상');
  const tables = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16, offset = buf.readUInt32BE(at + 8), length = buf.readUInt32BE(at + 12);
    if (offset + length > buf.length) throw invalid('표가 파일 밖을 가리킴');
    tables.set(buf.toString('latin1', at, at + 4), buf.subarray(offset, offset + length));
  }
  const need = (tag: string, min: number) => { const t = tables.get(tag); if (!t || t.length < min) throw invalid(`${tag.trim()} 표 없음`); return t; };
  try {
    const head = need('head', 54), hhea = need('hhea', 36), maxp = need('maxp', 6), hmtx = need('hmtx', 4), cmap = need('cmap', 4), name = need('name', 6);
    if (!tables.has('glyf') && !tables.has('CFF ') && !tables.has('CFF2')) throw invalid('글리프 표 없음');
    const unitsPerEm = head.readUInt16BE(18), glyphs = maxp.readUInt16BE(4), long = hhea.readUInt16BE(34);
    if (unitsPerEm < 16 || unitsPerEm > 16384 || !glyphs || !long || long > glyphs || hmtx.length < long * 4) throw invalid('치수 표 손상');
    const os2 = tables.get('OS/2');
    const win = os2 && os2.length >= 78 ? [os2.readUInt16BE(74), os2.readUInt16BE(76)] : [0, 0];
    // libass mimics GDI: the OS/2 win metrics when present, else hhea.
    const [ascent, descent] = win[0]! + win[1]! > 0 ? win : [hhea.readInt16BE(4), -hhea.readInt16BE(6)];
    const weight = os2 && os2.length >= 6 ? Math.max(100, Math.min(900, os2.readUInt16BE(4))) : 400;
    const advance = (gid: number) => hmtx.readUInt16BE(Math.min(gid, long - 1) * 4);
    // cmap: best Unicode subtable (format 12 over format 4).
    const subtables = Array.from({ length: cmap.readUInt16BE(2) }, (_, i) => ({ platform: cmap.readUInt16BE(4 + i * 8), encoding: cmap.readUInt16BE(6 + i * 8), offset: cmap.readUInt32BE(8 + i * 8) }))
      .filter(s => s.offset + 4 <= cmap.length && (s.platform === 0 || (s.platform === 3 && (s.encoding === 1 || s.encoding === 10))))
      .map(s => ({ ...s, format: cmap.readUInt16BE(s.offset) })).filter(s => s.format === 4 || s.format === 12).sort((a, b) => b.format - a.format);
    const sub = subtables[0]; if (!sub) throw invalid('유니코드 문자표 없음');
    const pairs: [number, number][] = [];
    const t = cmap.subarray(sub.offset);
    if (sub.format === 12) {
      const groups = t.readUInt32BE(12);
      if (16 + groups * 12 > t.length) throw invalid('문자표 손상');
      for (let i = 0; i < groups; i++) {
        const a = t.readUInt32BE(16 + i * 12), b = t.readUInt32BE(20 + i * 12), g = t.readUInt32BE(24 + i * 12);
        if (b < a || b > 0x10ffff || b - a > 70000) throw invalid('문자표 손상');
        for (let cp = a; cp <= b; cp++) if (g + cp - a < glyphs) pairs.push([cp, g + cp - a]);
      }
    } else {
      const seg = t.readUInt16BE(6) / 2, end = 14, start = 16 + seg * 2, delta = start + seg * 2, range = delta + seg * 2;
      if (range + seg * 2 > t.length) throw invalid('문자표 손상');
      for (let i = 0; i < seg; i++) {
        const a = t.readUInt16BE(start + i * 2), b = t.readUInt16BE(end + i * 2), d = t.readUInt16BE(delta + i * 2), ro = t.readUInt16BE(range + i * 2);
        for (let cp = a; cp <= b && cp < 0xffff; cp++) {
          let g = 0;
          if (!ro) g = (cp + d) & 0xffff;
          else { const at = range + i * 2 + ro + (cp - a) * 2; if (at + 2 <= t.length) { g = t.readUInt16BE(at); if (g) g = (g + d) & 0xffff; } }
          if (g && g < glyphs) pairs.push([cp, g]);
        }
      }
    }
    if (!pairs.length) throw invalid('문자가 없음');
    pairs.sort((x, y) => x[0] - y[0]);
    const advances: number[] = [];
    for (const [cp, g] of pairs) {
      const adv = advance(g), n = advances.length;
      if (n && advances[n - 2] === cp - 1 && advances[n - 1] === adv) advances[n - 2] = cp;
      else if (!n || advances[n - 2]! < cp) advances.push(cp, cp, adv);
    }
    // name table: prefer Windows English, then any Windows, then Mac Roman.
    const names = new Map<number, { rank: number; text: string }>();
    const records = name.readUInt16BE(2), storage = name.readUInt16BE(4);
    for (let i = 0; i < records && 6 + (i + 1) * 12 <= name.length; i++) {
      const at = 6 + i * 12, platform = name.readUInt16BE(at), lang = name.readUInt16BE(at + 4), id = name.readUInt16BE(at + 6), len = name.readUInt16BE(at + 8), off = storage + name.readUInt16BE(at + 10);
      if (off + len > name.length || ![1, 2, 4, 6, 16, 17].includes(id)) continue;
      const raw = name.subarray(off, off + len);
      const rank = platform === 3 ? (lang === 0x409 ? 3 : 2) : platform === 1 ? 1 : 0;
      if (!rank || (names.get(id)?.rank ?? 0) >= rank) continue;
      const text = (platform === 3 ? Buffer.from(raw).swap16().toString('utf16le') : raw.toString('latin1')).replace(/[\x00-\x1f\x7f]/g, '').trim();
      if (text) names.set(id, { rank, text });
    }
    const n = (id: number) => names.get(id)?.text ?? '';
    const family = (n(16) || n(1)).slice(0, 80), psName = n(6).replace(/[^\x21-\x7e]/g, '').slice(0, 63);
    if (!family || !psName) throw invalid('글꼴 이름 없음');
    const has = (cp: number) => pairs.some(p => p[0] === cp);
    const scripts = [has(0x41) && 'latin', has(0xac00) && 'hangul', has(0x3042) && 'kana', has(0x4e00) && 'han', has(0x410) && 'cyrillic'].filter((v): v is string => !!v);
    return { family, subfamily: n(17) || n(2) || 'Regular', psName, weight, format, glyphs, scripts, metrics: { unitsPerEm, ascent: ascent!, descent: descent!, advances } };
  } catch (e) {
    if ((e as { code?: string }).code === 'editor_font_invalid') throw e;
    throw invalid('표 손상');
  }
}

type ManifestEntry = { id: string; familyId: string; family: string; weight: number; file: string; licence: string; scripts: string[]; psName: string; bytes: number; sha256: string };
let bundledCache: FontFile[] | null = null;
function bundledFonts(): FontFile[] {
  if (bundledCache) return bundledCache;
  const manifest = JSON.parse(readFileSync(join(BUNDLED, 'fonts.json'), 'utf8')) as { fonts: ManifestEntry[] };
  return bundledCache = manifest.fonts.map(f => ({ id: f.id, familyId: f.familyId, family: f.family, weight: f.weight, path: join(BUNDLED, f.file), format: f.file.endsWith('.otf') ? 'otf' : 'ttf',
    bundled: true, licence: f.licence, scripts: f.scripts, psName: f.psName, bytes: f.bytes, sha256: f.sha256 }));
}
const userDir = (root: string) => join(root, 'fonts');
type UserMeta = Omit<FontFile, 'path' | 'bundled'>;
function userFonts(root: string): FontFile[] {
  const dir = userDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(n => n.endsWith('.json')).sort().flatMap(n => {
    try {
      const m = JSON.parse(readFileSync(join(dir, n), 'utf8')) as UserMeta;
      const path = join(dir, `${m.id}.${m.format}`);
      return safeId(m.id) && n === `${m.id}.json` && (m.format === 'ttf' || m.format === 'otf') && statSync(path).isFile() ? [{ ...m, path, bundled: false }] : [];
    } catch { return []; }
  });
}
/** Every font, bundled first. */
export const listFonts = (root: string): FontFile[] => [...bundledFonts(), ...userFonts(root)];
const metricsCache = new Map<string, CaptionFontMetrics>();
export function fontMetrics(font: FontFile): CaptionFontMetrics {
  let m = metricsCache.get(font.sha256);
  if (!m) { m = parseFont(readFileSync(font.path)).metrics; metricsCache.set(font.sha256, m); }
  return m;
}
export type ResolvedFont = FontFile & { metrics: CaptionFontMetrics };
/** The files to draw `fontId` at `weight` with, first to last (glyph fallback order). Never empty. */
export function resolveFonts(root: string, fontId: string, weight: number): ResolvedFont[] {
  return fontChain(listFonts(root), fontId === 'default' ? CAPTION_DEFAULT_FAMILY : fontId, weight).map(f => ({ ...f, metrics: fontMetrics(f) }));
}
/** The server-side text measurer for a resolved chain (same maths as the browser's). */
export const chainMeasure = (chain: readonly ResolvedFont[]): CaptionMeasure => {
  const tables = chain.map(f => f.metrics);
  return (text, _font, px) => tableWidth(text, tables, px);
};

const slug = (s: string) => s.normalize('NFKD').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40) || 'font';
const run = (bin: string, args: string[], cwd?: string) => new Promise<{ ok: boolean; missing: boolean; out: string }>(done =>
  execFile(bin, args, { cwd, timeout: 15000, env: { PATH: process.env.PATH, HOME: process.env.HOME } }, (err, out) =>
    done({ ok: !err, missing: (err as NodeJS.ErrnoException | null)?.code === 'ENOENT', out: String(out) })));
/** Second opinion from the libraries that will really open the file: fontconfig, else an FFmpeg drawtext dry run. */
async function readableByTools(path: string) {
  const fc = await run('fc-scan', ['--format', '%{family}\n', path]);
  if (!fc.missing) return fc.ok && fc.out.trim().length > 0;
  const ff = await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x32:d=0.04', '-vf', `drawtext=fontfile=${basename(path)}:text=Ag`, '-frames:v', '1', '-f', 'null', '-'], dirname(path));
  return ff.missing ? true : ff.ok;
}
/** Validate and store one uploaded font. Idempotent: the same bytes give the same id. */
export async function addUserFont(root: string, name: string, body: Buffer): Promise<FontFile> {
  if (!body.length) throw invalid('빈 파일');
  if (body.length > FONT_MAX_BYTES) throw tooLarge();
  const parsed = parseFont(body);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const id = `${slug(parsed.family + '-' + parsed.weight)}-${sha256.slice(0, 8)}`;
  const dir = userDir(root); await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.${parsed.format}`), tmp = join(dir, `.upload-${sha256.slice(0, 16)}.${parsed.format}`);
  await writeFile(tmp, body);
  try {
    // The dry run reads a fixed relative name, so no user text ever reaches a filter string.
    if (!(await readableByTools(tmp))) throw invalid('글꼴 엔진이 열지 못함');
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
  const display = name.replace(/\.(ttf|otf)$/i, '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80);
  const meta: UserMeta = { id, familyId: id, family: display || `${parsed.family} ${parsed.subfamily}`.trim(), weight: parsed.weight, format: parsed.format, licence: 'user', scripts: parsed.scripts, psName: parsed.psName, bytes: body.length, sha256 };
  await writeFile(join(dir, `${id}.json`), JSON.stringify(meta, null, 2));
  metricsCache.set(sha256, parsed.metrics);
  return { ...meta, path, bundled: false };
}
export async function removeUserFont(root: string, id: string) {
  const font = listFonts(root).find(f => f.id === id);
  if (!font) throw mediaError(404, 'editor_font_missing', '글꼴을 찾을 수 없습니다. 글꼴 목록을 새로 고치세요.');
  if (font.bundled) throw mediaError(409, 'editor_font_bundled', '기본으로 들어 있는 글꼴은 지울 수 없습니다.');
  await rm(font.path, { force: true }); await rm(join(userDir(root), `${id}.json`), { force: true });
}

const view = (f: FontFile) => ({ id: f.id, familyId: f.familyId, family: f.family, weight: f.weight, format: f.format, bundled: f.bundled, licence: f.licence, scripts: f.scripts, bytes: f.bytes,
  url: `/api/editor/fonts/${f.id}/file?v=${f.sha256.slice(0, 12)}`, metricsUrl: `/api/editor/fonts/${f.id}/metrics?v=${f.sha256.slice(0, 12)}` });
export type FontView = ReturnType<typeof view>;
const IMMUTABLE = 'public, max-age=31536000, immutable';
export function registerEditorFonts(app: FastifyInstance, root: string) {
  app.register(async api => {
    api.setErrorHandler((err, _req, reply) => {
      const status = (err as { statusCode?: number } | null)?.statusCode;
      const problem = err instanceof HttpError ? err : status === 413 ? tooLarge() : status === 415 ? uploadType()
        : status === 400 ? mediaError(400, 'editor_invalid_request', '요청 형식을 읽을 수 없습니다. 편집기를 새로 고친 뒤 다시 시도하세요.')
        : mediaError(500, 'editor_font_internal', '글꼴 작업을 마치지 못했습니다. 로컬 서버를 재시작한 뒤 다시 시도하세요.');
      if (problem.status >= 500) api.log.error({ code: problem.code }, '글꼴 작업 실패');
      return reply.code(problem.status).type('application/json').send({ error: { code: problem.code, message: problem.message } });
    });
    api.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FONT_MAX_BYTES + 1024 }, (_req, body, done) => done(null, body));
    const find = (id: string) => {
      const font = safeId(id) ? listFonts(root).find(f => f.id === id) : undefined;
      if (!font) throw mediaError(404, 'editor_font_missing', '글꼴을 찾을 수 없습니다. 글꼴 목록을 새로 고치세요.');
      return font;
    };
    api.get('/editor/fonts', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); return { defaultFamily: CAPTION_DEFAULT_FAMILY, fonts: listFonts(root).map(view) }; });
    api.post<{ Querystring: { name?: string } }>('/editor/fonts', { bodyLimit: FONT_MAX_BYTES + 1024 }, async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw uploadType();
      const font = await addUserFont(root, typeof req.query.name === 'string' ? req.query.name : '', req.body);
      return reply.code(201).send(view(font));
    });
    api.delete<{ Params: { id: string } }>('/editor/fonts/:id', async (req, reply) => { await removeUserFont(root, find(req.params.id).id); return reply.code(204).send(); });
    api.get<{ Params: { id: string } }>('/editor/fonts/:id/file', async (req, reply) => {
      const font = find(req.params.id);
      reply.header('Cache-Control', IMMUTABLE);
      return sendEditorFile(req, reply, font.path, font.format === 'otf' ? 'font/otf' : 'font/ttf');
    });
    api.get<{ Params: { id: string } }>('/editor/fonts/:id/metrics', async (req, reply) => { reply.header('Cache-Control', IMMUTABLE); return fontMetrics(find(req.params.id)); });
  });
}
