/** Face finder for thumbnails: Apple's Vision framework (VNDetectFaceLandmarksRequest: face box, yaw, eye outlines) through a tiny Swift tool that this
 * file compiles once with the system `swiftc` into <root>/thumbnail-tools/. Local and free: no network, no model download,
 * no package. Where there is no `swiftc` (not macOS) or the build fails, detectFaces returns null and the thumbnail maker
 * treats every frame as "face unknown", which sends it to the layouts that never put anything over the picture.
 *
 * Orientation: the tool first reads the picture as it is; when that finds no confident face it also reads it turned a
 * quarter, half and three-quarter turn and keeps the turn with the strongest face, then maps the box back onto the
 * original pixels (`rot` says how many clockwise quarter turns the picture needed). A sideways phone clip is therefore
 * found, and its box still lies on the pixels the thumbnail is cut from.
 *
 * Boxes are normalised to the picture, origin top-left. Vision's box covers the face only: hair, ears and neck are added
 * by protectedHead() in thumbnail-compose.ts. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

/** `yaw` (radians, when Vision gives one): positive = the face is turned so that its ear shows on the LEFT of the picture, negative = on the right (checked on real frames). */
export interface FaceBox { x: number; y: number; w: number; h: number; conf: number; rot: number; yaw?: number; /** eye outline height/width, the smaller eye; below ~0.22 the eyes are closed or squinting */ eyes?: number }
export interface FaceScan { w: number; h: number; faces: FaceBox[] }
export const FACE_MIN_CONF = 0.6;

const SWIFT = `import Foundation
import Vision
import ImageIO

// Usage: facedetect <image>...   Prints {"<path>": {"w":W,"h":H,"faces":[{x,y,w,h,conf,rot}]} } with boxes normalised to the
// ORIGINAL pixel grid, origin top-left. rot is the clockwise quarter-turns the picture needed to be upright (0 up, 1 right, 2 down, 3 left).
func orient(_ r: Int) -> CGImagePropertyOrientation { [CGImagePropertyOrientation.up, .right, .down, .left][r] }
// Upright-space (top-left origin, normalised) point -> original-space point for a picture that needed r clockwise quarter-turns.
func back(_ r: Int, _ u: Double, _ v: Double) -> (Double, Double) {
  switch r { case 1: return (v, 1 - u); case 2: return (1 - u, 1 - v); case 3: return (1 - v, u); default: return (u, v) }
}
func detect(_ img: CGImage, _ r: Int) -> [[String: Double]] {
  let req = VNDetectFaceLandmarksRequest()
  let h = VNImageRequestHandler(cgImage: img, orientation: orient(r), options: [:])
  do { try h.perform([req]) } catch { return [] }
  var out: [[String: Double]] = []
  for f in req.results ?? [] {
    let b = f.boundingBox, u0 = Double(b.minX), u1 = Double(b.maxX), v0 = 1 - Double(b.maxY), v1 = 1 - Double(b.minY)
    let p = back(r, u0, v0), q = back(r, u1, v1)
    var d: [String: Double] = ["x": min(p.0, q.0), "y": min(p.1, q.1), "w": abs(q.0 - p.0), "h": abs(q.1 - p.1), "conf": Double(f.confidence), "rot": Double(r)]
    if let yaw = f.yaw { d["yaw"] = yaw.doubleValue }
    // Eye openness: height / width of each eye's outline (box-relative units, faces are close to square), smaller of the two.
    func ear(_ e: VNFaceLandmarkRegion2D?) -> Double? {
      guard let p = e?.normalizedPoints, p.count > 3 else { return nil }
      let xs = p.map { Double($0.x) }, ys = p.map { Double($0.y) }
      let w = (xs.max()! - xs.min()!) * Double(b.width), h = (ys.max()! - ys.min()!) * Double(b.height)
      return w > 0 ? h / w : nil
    }
    if let l = ear(f.landmarks?.leftEye), let rr = ear(f.landmarks?.rightEye) { d["eyes"] = min(l, rr) }
    out.append(d)
  }
  return out
}
var result: [String: Any] = [:]
for path in CommandLine.arguments.dropFirst() {
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil), let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { result[path] = ["w": 0, "h": 0, "faces": []]; continue }
  var faces = detect(img, 0)
  if !faces.contains(where: { ($0["conf"] ?? 0) >= 0.6 }) {
    // No upright face: try the three turned views and keep the strongest one.
    var best: [[String: Double]] = faces, score = faces.map { ($0["conf"] ?? 0) * ($0["w"] ?? 0) * ($0["h"] ?? 0) }.max() ?? 0
    for r in 1...3 { let f = detect(img, r); let s = f.map { ($0["conf"] ?? 0) * ($0["w"] ?? 0) * ($0["h"] ?? 0) }.max() ?? 0; if s > score { best = f; score = s } }
    faces = best
  }
  result[path] = ["w": img.width, "h": img.height, "faces": faces]
}
let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
`;
const toolId = createHash('sha256').update(SWIFT).digest('hex').slice(0, 10);
const building = new Map<string, Promise<string | null>>();

/** Path of the compiled detector, building it on first use. null when it cannot be built here. */
export function faceTool(root: string): Promise<string | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  const dir = join(root, 'thumbnail-tools'), bin = join(dir, `facedetect-${toolId}`);
  if (existsSync(bin)) return Promise.resolve(bin);
  if (!building.has(bin)) building.set(bin, (async () => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const src = join(dir, `facedetect-${toolId}.swift`), tmp = `${bin}.${process.pid}.tmp`;
      await new Promise<void>((done, fail) => { const w = execFile('/bin/sh', ['-c', 'cat > "$0"', src], (e) => (e ? fail(e) : done())); w.stdin?.end(SWIFT); });
      await new Promise<void>((done, fail) => execFile('swiftc', ['-O', src, '-o', tmp], { timeout: 180_000, env: process.env }, (e) => (e ? fail(e) : done())));
      await rename(tmp, bin);
      return bin;
    } catch { return null; }
    finally { building.delete(bin); }
  })());
  return building.get(bin)!;
}

/** Faces of each image file, or null when no detector is available. A file that cannot be read has no faces. */
export async function detectFaces(root: string, files: readonly string[]): Promise<Map<string, FaceScan> | null> {
  if (!files.length) return new Map();
  const bin = await faceTool(root);
  if (!bin) return null;
  const out = new Map<string, FaceScan>();
  for (let i = 0; i < files.length; i += 24) {
    const chunk = files.slice(i, i + 24);
    const text = await new Promise<string | null>((done) => execFile(bin, chunk, { timeout: 60_000, maxBuffer: 8_000_000 }, (e, so) => done(e ? null : String(so))));
    if (text === null) return null;
    try {
      const j = JSON.parse(text) as Record<string, FaceScan>;
      for (const f of chunk) out.set(f, j[f] ?? { w: 0, h: 0, faces: [] });
    } catch { return null; }
  }
  return out;
}

export type FaceVerdict =
  | { status: 'one'; face: FaceBox; reason: string }
  | { status: 'none' | 'uncertain'; reason: string };
/** One clear face, or why not. A second face of at least 45 % of the main one's area, a weak score, a box cut by the picture
 * edge, or a box that is tiny or huge make the frame "uncertain": layouts then never rely on where the face is. */
export function judgeFaces(scan: FaceScan | undefined): FaceVerdict {
  if (!scan || !scan.faces.length) return { status: 'none', reason: 'no face found' };
  const faces = [...scan.faces].sort((a, b) => b.w * b.h - a.w * a.h);
  const f = faces[0]!;
  if (f.conf < FACE_MIN_CONF) return { status: 'uncertain', reason: `weak face (${f.conf.toFixed(2)})` };
  const second = faces[1];
  if (second && second.conf >= 0.4 && second.w * second.h >= 0.45 * f.w * f.h) return { status: 'uncertain', reason: 'two comparable faces' };
  const e = 0.004;
  if (f.x < -e || f.y < -e || f.x + f.w > 1 + e || f.y + f.h > 1 + e) return { status: 'uncertain', reason: 'face box leaves the picture' };
  if (f.h < 0.08) return { status: 'uncertain', reason: 'face too small to trust' };
  if (f.h > 0.9 || f.w > 0.7) return { status: 'uncertain', reason: 'face fills the picture' };
  return { status: 'one', face: f, reason: `one face, ${f.conf.toFixed(2)}` };
}
