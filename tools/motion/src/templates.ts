// motion-spec/1 -> one HyperFrames composition (a standalone index.html with a paused GSAP timeline registered as
// window.__timelines.main). The page background stays transparent so the MOV render keeps an alpha channel.
import type { MotionSpec, MotionTemplate } from "./types.ts";

/** Text the template can show without shrinking below a readable size; longer text fails the render check (exit 2). */
export const TEMPLATE_LIMITS: Record<MotionTemplate, { headline: number; subline: number }> = {
  lower_third: { headline: 48, subline: 72 },
  keyword_pop: { headline: 24, subline: 40 },
  callout: { headline: 40, subline: 80 },
};

/**
 * Inter is bundled with HyperFrames; Noto Sans KR (Hangul) is fetched once from Google Fonts by the HyperFrames
 * compiler and cached under ~/.cache/hyperframes/fonts (a read, no upload). System fonts are avoided: the compiler
 * embeds them whole (Apple SD Gothic Neo is 54 MB and tripled the render time in S6).
 */
const FONT_STACK = `Inter, "Noto Sans KR", sans-serif`;

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Font size (px) so `chars` glyphs of about 0.56 em fit `width`, capped by `cap`. */
const fit = (width: number, chars: number, cap: number): number => Math.max(10, Math.floor(Math.min(cap, (width * 0.86) / (Math.max(chars, 4) * 0.56))));

const sec = (ms: number): string => (ms / 1000).toFixed(3);

export function textViolations(spec: MotionSpec): string[] {
  const lim = TEMPLATE_LIMITS[spec.template];
  const out: string[] = [];
  if ([...spec.headline].length > lim.headline) out.push(`motion.text: headline has ${[...spec.headline].length} characters, ${spec.template} shows at most ${lim.headline}`);
  if (spec.subline !== null && [...spec.subline].length > lim.subline) out.push(`motion.text: subline has ${[...spec.subline].length} characters, ${spec.template} shows at most ${lim.subline}`);
  return out;
}

interface Parts {
  css: string;
  body: string;
  timeline: string;
}

function lowerThird(s: MotionSpec, total: number): Parts {
  const h = s.height;
  const textW = s.width * 0.88;
  const head = fit(textW, [...s.headline].length, h * 0.34);
  const sub = s.subline ? fit(textW, [...s.subline].length, h * 0.2) : 0;
  return {
    css: `
  #lt-bar { position: absolute; left: 0; top: 8%; width: 3.5%; height: 84%; background: ${s.accent}; border-radius: 4px; }
  #lt-panel { position: absolute; left: 5%; top: 8%; width: 93%; height: 84%; background: rgba(12,12,16,0.78); border-radius: 10px; }
  #lt-head { position: absolute; left: 9%; top: ${s.subline ? "16%" : "30%"}; color: ${s.text_color}; font-size: ${head}px; font-weight: 700; white-space: nowrap; }
  #lt-sub { position: absolute; left: 9%; top: 58%; color: ${s.text_color}; opacity: 0.85; font-size: ${sub}px; font-weight: 400; white-space: nowrap; }`,
    body: `
  <div id="lt-bar"></div>
  <div id="lt-panel"></div>
  <div id="lt-head">${escapeHtml(s.headline)}</div>${s.subline ? `\n  <div id="lt-sub">${escapeHtml(s.subline)}</div>` : ""}`,
    timeline: `
  tl.fromTo("#lt-bar", { scaleY: 0 }, { scaleY: 1, duration: 0.25, ease: "power3.out" }, 0);
  tl.fromTo("#lt-panel", { opacity: 0, x: -40 }, { opacity: 1, x: 0, duration: 0.35, ease: "power3.out" }, 0.08);
  tl.fromTo("#lt-head", { opacity: 0, x: -30 }, { opacity: 1, x: 0, duration: 0.35, ease: "power3.out" }, 0.18);${s.subline ? `\n  tl.fromTo("#lt-sub", { opacity: 0, x: -30 }, { opacity: 0.85, x: 0, duration: 0.35, ease: "power3.out" }, 0.3);` : ""}
  tl.fromTo("#root-inner", { opacity: 1 }, { opacity: 0, duration: 0.3, ease: "power2.in" }, ${sec(Math.max(0, total - 300))});`,
  };
}

function keywordPop(s: MotionSpec, total: number): Parts {
  const h = s.height;
  const head = fit(s.width * 0.9, [...s.headline].length, h * (s.subline ? 0.4 : 0.5));
  const sub = s.subline ? fit(s.width * 0.9, [...s.subline].length, h * 0.18) : 0;
  return {
    css: `
  #kp-pill { position: absolute; left: 4%; top: ${s.subline ? "6%" : "14%"}; width: 92%; height: ${s.subline ? "62%" : "72%"}; background: ${s.accent}; border-radius: 999px; display: flex; align-items: center; justify-content: center; }
  #kp-head { color: ${s.text_color}; font-size: ${head}px; font-weight: 900; white-space: nowrap; }
  #kp-subwrap { position: absolute; left: 0; width: 100%; top: 72%; text-align: center; }
  #kp-sub { display: inline-block; padding: 0 0.5em; border-radius: 8px; background: rgba(12,12,16,0.72); color: #FFFFFF; font-size: ${sub}px; font-weight: 700; white-space: nowrap; }`,
    body: `
  <div id="kp-pill"><div id="kp-head">${escapeHtml(s.headline)}</div></div>${s.subline ? `\n  <div id="kp-subwrap"><span id="kp-sub">${escapeHtml(s.subline)}</span></div>` : ""}`,
    timeline: `
  tl.fromTo("#kp-pill", { scale: 0.2, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out(2.2)" }, 0);
  tl.fromTo("#kp-head", { scale: 0.6 }, { scale: 1, duration: 0.45, ease: "back.out(2.6)" }, 0.12);${s.subline ? `\n  tl.fromTo("#kp-subwrap", { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.3, ease: "power2.out" }, 0.35);` : ""}
  tl.fromTo("#root-inner", { opacity: 1, scale: 1 }, { opacity: 0, scale: 0.85, duration: 0.25, ease: "power2.in" }, ${sec(Math.max(0, total - 250))});`,
  };
}

function callout(s: MotionSpec, total: number): Parts {
  const h = s.height;
  const textW = s.width * 0.8;
  const head = fit(textW, [...s.headline].length, h * (s.subline ? 0.24 : 0.32));
  const sub = s.subline ? fit(textW, [...s.subline].length, h * 0.15) : 0;
  return {
    css: `
  #co-card { position: absolute; left: 3%; top: 6%; width: 94%; height: 88%; background: rgba(255,255,255,0.94); border-left: ${Math.max(4, Math.round(s.width * 0.025))}px solid ${s.accent}; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.35); }
  #co-head { position: absolute; left: 10%; top: ${s.subline ? "22%" : "34%"}; color: ${s.text_color}; font-size: ${head}px; font-weight: 700; white-space: nowrap; }
  #co-sub { position: absolute; left: 10%; top: 58%; color: ${s.text_color}; opacity: 0.75; font-size: ${sub}px; font-weight: 400; white-space: nowrap; }`,
    body: `
  <div id="co-card"></div>
  <div id="co-head">${escapeHtml(s.headline)}</div>${s.subline ? `\n  <div id="co-sub">${escapeHtml(s.subline)}</div>` : ""}`,
    timeline: `
  tl.fromTo("#co-card", { opacity: 0, y: -30 }, { opacity: 1, y: 0, duration: 0.35, ease: "power3.out" }, 0);
  tl.fromTo("#co-head", { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.3, ease: "power2.out" }, 0.2);${s.subline ? `\n  tl.fromTo("#co-sub", { opacity: 0, y: 14 }, { opacity: 0.75, y: 0, duration: 0.3, ease: "power2.out" }, 0.34);` : ""}
  tl.fromTo("#root-inner", { opacity: 1, y: 0 }, { opacity: 0, y: -20, duration: 0.3, ease: "power2.in" }, ${sec(Math.max(0, total - 300))});`,
  };
}

const TEMPLATES: Record<MotionTemplate, (s: MotionSpec, totalMs: number) => Parts> = { lower_third: lowerThird, keyword_pop: keywordPop, callout };

/** File name of GSAP next to index.html (copied from the HyperFrames package, so the render needs no network). */
export const GSAP_FILE = "gsap.min.js";

export function compositionHtml(spec: MotionSpec): string {
  const p = TEMPLATES[spec.template](spec, spec.duration_ms);
  return `<!doctype html>
<!-- motion-spec/1 ${spec.template}, generated by tools/motion (WS4b) -->
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: transparent; }
  #root { position: absolute; inset: 0; overflow: hidden; font-family: ${FONT_STACK}; }
  #root-inner { position: absolute; inset: 0; }${p.css}
</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${sec(spec.duration_ms)}" data-width="${spec.width}" data-height="${spec.height}" data-fps="${spec.fps}">
 <div id="root-inner">${p.body}
 </div>
</div>
<script src="${GSAP_FILE}"></script>
<script>
  const tl = gsap.timeline({ paused: true });${p.timeline}
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
</script>
</body>
</html>
`;
}
