// Thumbnail composition geometry (pure) and the face finder on a real vlog frame. The geometry tests use the shapes that
// matter: a big centred face (the usual selfie), faces on either side (a "faces sit left" prior must not decide), a turned head.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BASE_H, BASE_W, MIN_TITLE, OUT_H, OUT_W, STAMP, checkPlan, choosePlan, overlaps, planBand, planPanel, planScene, planSplit, protectedHead, safePlan, type Rect,
} from '../src/editor/thumbnail-compose.ts';
import { detectFaces, judgeFaces } from '../src/editor/thumbnail-face.ts';
import { faceUnit } from '../src/editor/thumbnail.ts';

const face = (x: number, y: number, w: number, h: number, extra = {}) => ({ x, y, w, h, conf: 0.9, rot: 0, ...extra });
const inFrame = (r: Rect) => r.x >= -1 && r.y >= -1 && r.x + r.w <= OUT_W + 1 && r.y + r.h <= OUT_H + 1;

describe('protected head', () => {
  it('adds hair above and ears at the sides, clipped to the frame', () => {
    const h = protectedHead(face(0.4, 0.3, 0.2, 0.3, { yaw: 0 }));
    expect(h.x).toBeLessThan(0.4 * OUT_W); expect(h.x + h.w).toBeGreaterThan(0.6 * OUT_W); expect(h.y).toBeLessThan(0.3 * OUT_H); expect(inFrame(h)).toBe(true);
    expect(protectedHead(face(0.4, 0.02, 0.2, 0.3)).y).toBe(0);
  });
  it('makes the ear side wider on a turned head: positive yaw = ear on the left', () => {
    const l = protectedHead(face(0.4, 0.3, 0.2, 0.3, { yaw: 0.8 })), r = protectedHead(face(0.4, 0.3, 0.2, 0.3, { yaw: -0.8 }));
    expect(0.4 * OUT_W - l.x).toBeGreaterThan(0.4 * OUT_W - r.x); expect(r.x + r.w).toBeGreaterThan(l.x + l.w);
    // unknown yaw is the safe symmetric case
    const u = protectedHead(face(0.4, 0.3, 0.2, 0.3));
    expect(u.w).toBeGreaterThanOrEqual(Math.max(l.w, r.w) - 1);
  });
});

describe('plans never put the title on the head', () => {
  const title = (plan: ReturnType<typeof planScene> & object): Rect => ({ x: plan.zone.x, y: 220, w: plan.zone.w, h: 280 });
  it('scene: a small face on the LEFT gets the title on the right, and the mirror image the other way (no side prior)', () => {
    const a = planScene(protectedHead(face(0.12, 0.25, 0.14, 0.25)), 520)!, b = planScene(protectedHead(face(0.74, 0.25, 0.14, 0.25)), 520)!;
    expect(a.align).toBe('right'); expect(b.align).toBe('left');
    for (const p of [a, b]) { expect(p.head && overlaps(title(p), p.head, 12)).toBe(false); expect(checkPlan(p, title(p))).toEqual([]); expect(p.zone.w).toBeGreaterThanOrEqual(520 - 2); }
  });
  it('scene: a big centred face leaves no room, so it declines instead of covering it', () => {
    expect(planScene(protectedHead(face(0.36, 0.1, 0.3, 0.55)), 520)).toBeNull();
  });
  it('split: the crop holds the whole head, inside the picture half, title zone beside it', () => {
    const head = protectedHead(face(0.36, 0.25, 0.22, 0.4, { yaw: -0.3 })), p = planSplit(head)!;
    expect(p).not.toBeNull(); expect(p.head!.x).toBeGreaterThanOrEqual(p.dest.x - 2); expect(p.head!.x + p.head!.w).toBeLessThanOrEqual(p.dest.x + p.dest.w + 2);
    expect(overlaps(p.zone, p.dest)).toBe(false); expect(p.crop.x + p.crop.w).toBeLessThanOrEqual(BASE_W + 1); expect(p.crop.y + p.crop.h).toBeLessThanOrEqual(BASE_H + 1);
    expect(planSplit(protectedHead(face(0.2, 0.0, 0.6, 0.95)))).toBeNull(); // a face that fills the frame: no crop can hold it
  });
  it('band: strip when the head fits above the band, overlay when it ends above it, otherwise the whole frame shown', () => {
    expect(planBand({ x: 500, y: 0, w: 300, h: 400 }).fit).toBe('cover');
    expect(planBand({ x: 400, y: 0, w: 500, h: 600 }).fit).toBe('contain');
    expect(planBand(null).fit).toBe('contain');
    const p = planBand({ x: 500, y: 40, w: 300, h: 400 }); expect(overlaps(p.head!, p.panels[0]!.rect)).toBe(false);
  });
  it('safe plans keep the whole frame: nothing is cut and the title zone is separate from the picture', () => {
    for (const rank of [0, 1, 2]) {
      const p = safePlan(rank); expect(p.crop).toEqual({ x: 0, y: 0, w: BASE_W, h: BASE_H }); expect(overlaps(p.zone, p.dest)).toBe(false);
      expect(p.zone.w).toBeGreaterThanOrEqual(MIN_TITLE * 5); expect(inFrame(p.zone)).toBe(true);
    }
    expect(planPanel(null, true).dest.x).toBe(0);
  });
  it('bottom band and panels keep the title out of the duration-stamp corner', () => {
    const p = planBand(null); expect(p.zone.x + p.zone.w).toBeLessThanOrEqual(STAMP.x);
    expect(checkPlan(p, { x: 900, y: 600, w: 300, h: 100 })).toContain('title in the duration-stamp corner');
  });
  it('checkPlan flags a title on the head', () => {
    const p = planScene(protectedHead(face(0.12, 0.25, 0.14, 0.25)), 520)!;
    expect(checkPlan(p, { ...p.head!, w: 100 })).toContain('title touches the head');
  });
  it('choosePlan: centred large face falls through scene to split/band; unknown face gets a safe plan; a title that does not fit moves on', async () => {
    const big = protectedHead(face(0.36, 0.1, 0.3, 0.5));
    expect((await choosePlan(0, big, () => true, 560, big)).concept).not.toBe('scene');
    expect((await choosePlan(1, null, () => true)).concept).toBe('panel');
    const p = await choosePlan(0, protectedHead(face(0.1, 0.25, 0.14, 0.25)), (c) => c.concept !== 'scene');
    expect(p.concept).not.toBe('scene');
    const none = await choosePlan(0, big, () => false, 560, big);
    expect(none.fit).toBe('contain'); expect(none.head).toBeNull();
  });
  it('sweeps every face position and size: any plan returned keeps the head inside its picture and clear of the title zone', () => {
    let plans = 0;
    for (let x = 0.05; x < 0.8; x += 0.1) for (let y = 0; y < 0.5; y += 0.12) for (const h of [0.2, 0.35, 0.5, 0.65]) {
      const w = h * 0.56 * OUT_H / OUT_W * 1.0, f = face(x, y, Math.min(w, 0.9 - x), h);
      for (const yaw of [undefined, 0.8, -0.8]) {
        const head = protectedHead({ ...f, ...(yaw === undefined ? {} : { yaw }) });
        for (const p of [planScene(head, 540), planSplit(head), planBand(protectedHead(f, 0.03))]) {
          if (!p || !p.head) continue;
          plans++;
          expect(inFrame(p.head)).toBe(true);
          if (p.fit !== 'contain') expect(p.head.x >= p.dest.x - 2 && p.head.x + p.head.w <= p.dest.x + p.dest.w + 2 && p.head.y >= p.dest.y - 2 && p.head.y + p.head.h <= p.dest.y + p.dest.h + 2).toBe(true);
          expect(overlaps(p.zone, p.head, 8)).toBe(false);
        }
      }
    }
    expect(plans).toBeGreaterThan(40);
  });
});

describe('face part of the score', () => {
  it('lifts a clear mid-size face with open eyes over a tiny, edge-cut or blinking one', () => {
    const v = (f: object) => ({ status: 'one' as const, reason: '', face: face(0.4, 0.2, 0.25, 0.45, f) });
    const good = faceUnit(v({ eyes: 0.4 }));
    expect(good).toBeGreaterThan(0.85); expect(faceUnit(v({ eyes: 0.15 }))).toBeLessThan(good / 3);
    expect(faceUnit(v({ x: 0.01 }))).toBeLessThan(good); expect(faceUnit(v({ h: 0.1, w: 0.06 }))).toBeLessThan(good - 0.2);
    expect(faceUnit({ status: 'none', reason: '' })).toBe(0);
  });
  it('judges frames: none, weak, two faces, face cut by the edge are not trusted', () => {
    expect(judgeFaces(undefined).status).toBe('none');
    expect(judgeFaces({ w: 1, h: 1, faces: [face(0.4, 0.2, 0.2, 0.3, { conf: 0.4 })] }).status).toBe('uncertain');
    expect(judgeFaces({ w: 1, h: 1, faces: [face(0.2, 0.2, 0.2, 0.3), face(0.6, 0.2, 0.18, 0.28)] }).status).toBe('uncertain');
    expect(judgeFaces({ w: 1, h: 1, faces: [face(0.9, 0.2, 0.2, 0.3)] }).status).toBe('uncertain');
    expect(judgeFaces({ w: 1, h: 1, faces: [face(0.4, 0.2, 0.2, 0.3), face(0.7, 0.3, 0.05, 0.08, { conf: 0.5 })] }).status).toBe('one');
  });
});

describe.skipIf(process.platform !== 'darwin' || !process.env.CUTROOM_TEST_FACE_IMAGE)('Apple Vision on an opted-in local portrait', () => {
  const photo = resolve(process.env.CUTROOM_TEST_FACE_IMAGE || '.');
  it('finds the face upright and when the picture is turned a quarter, half or three-quarter turn, mapped back to the original pixels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cutroom-face-'));
    try {
      const ff = (...a: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
      const files = { up: photo } as Record<string, string>;
      // transpose=1: rotate 90 clockwise; transpose=2: counter-clockwise; hflip+vflip: 180
      for (const [name, vf] of [['cw', 'transpose=1'], ['ccw', 'transpose=2'], ['half', 'hflip,vflip']] as const) { files[name] = join(dir, `${name}.jpg`); ff('-i', photo, '-vf', vf, files[name]!); }
      const got = await detectFaces(dir, Object.values(files));
      expect(got, 'no swiftc here').not.toBeNull();
      const up = got!.get(photo)!.faces[0]!; expect(up).toBeTruthy(); expect(up.conf).toBeGreaterThan(0.6); expect(up.h).toBeGreaterThan(0.3);
      // Where the upright face is, expressed in each turned picture's own pixels: the tool must report it on the turned picture's grid.
      const expectBox = { cw: { x: 1 - up.y - up.h, y: up.x, w: up.h, h: up.w }, ccw: { x: up.y, y: 1 - up.x - up.w, w: up.h, h: up.w }, half: { x: 1 - up.x - up.w, y: 1 - up.y - up.h, w: up.w, h: up.h } };
      for (const name of ['cw', 'ccw', 'half'] as const) {
        const f = got!.get(files[name]!)!.faces[0];
        expect(f, name).toBeTruthy();
        const e = expectBox[name];
        expect(Math.abs(f!.x - e.x), `${name} x`).toBeLessThan(0.07); expect(Math.abs(f!.y - e.y), `${name} y`).toBeLessThan(0.05);
        expect(Math.abs(f!.w - e.w), `${name} w`).toBeLessThan(0.05); expect(Math.abs(f!.h - e.h), `${name} h`).toBeLessThan(0.05);
      }
      expect(up.rot).toBe(0); // Vision itself reads these turned pictures; the tool's own turn-and-map-back is the fallback when it does not
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 240_000);
});
