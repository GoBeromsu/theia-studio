/** Static, reviewed icon catalogue for glossary cards. Nothing here is fetched at run time and no SVG is ever rendered:
 * every entry draws one of the built-in pixel glyphs (EXPLAINER_ICONS in contracts/editor-motion.ts, geometry checked into the repo),
 * so the preview (MotionOverlay) and the export (render-motion drawbox) stay identical offline.
 *
 * kind 'semantic' = a generic pictogram that stands for the idea; it is NOT the product's logo and the UI/agent must not call it one.
 * `brand` records what we know about the real mark (source, licence, guidelines, evidence date) and why it is or is not drawn.
 * Current decision for every brand: not drawn. The card pipeline recolours glyphs into the house palette and pixelates them, which
 * the checked guidelines forbid (Obsidian: "do not edit, change, distort, recolor"; commercial use needs permission), and Simple Icons'
 * CC0 covers the path data only, not trademark rights. A brand mark would need its own full-colour, undistorted, rights-cleared asset path. */
import type { ExplainerIcon } from '../../../../contracts/editor-motion.ts';

export interface BrandEvidence {
  name: string;
  /** Where the mark's geometry is published (the reviewed source, not a caller URL). */
  markSource: string;
  /** Licence of the geometry file, and the trademark position. */
  geometryLicence: string; trademark: string;
  guidelines?: string;
  /** Date the evidence was read (YYYY-MM-DD). */
  checked: string;
  drawn: false; reason: string;
}
export interface IconEntry {
  id: string; label: string; labelKo: string; aliases: string[];
  kind: 'semantic' | 'brand';
  /** Built-in pixel glyph that is actually drawn. */
  glyph: ExplainerIcon;
  /** Provenance of the drawn glyph. */
  source: string; licence: string;
  brand?: BrandEvidence;
}
const HOUSE = { source: 'contracts/editor-motion.ts EXPLAINER_ICONS (original pixel art made for this repository)', licence: 'project-internal, original work' };
const SI = 'https://github.com/simple-icons/simple-icons (simple-icons@16.39.0, data/simple-icons.json)';
const NOT_DRAWN = 'cards recolour and pixelate glyphs; the mark may not be recoloured or distorted and trademark rights are not cleared, so a semantic glyph is drawn instead';

export const ICON_CATALOG: readonly IconEntry[] = [
  { id: 'obsidian', label: 'Obsidian (note app)', labelKo: '옵시디언 (노트 앱)', aliases: ['obsidian', '옵시디언', 'vault', '볼트'], kind: 'semantic', glyph: 'note', ...HOUSE,
    brand: { name: 'Obsidian', markSource: `${SI}: slug obsidian, source https://obsidian.md`, geometryLicence: 'CC0-1.0 (Simple Icons path data)', trademark: 'Obsidian name, logo and app icon are trademarks; commercial use requires contacting Obsidian',
      guidelines: 'https://obsidian.md/brand', checked: '2026-12-03', drawn: false, reason: NOT_DRAWN } },
  { id: 'mcp', label: 'MCP (Model Context Protocol)', labelKo: 'MCP (모델 컨텍스트 프로토콜)', aliases: ['mcp', 'model context protocol', '모델 컨텍스트 프로토콜'], kind: 'semantic', glyph: 'chip', ...HOUSE,
    brand: { name: 'Model Context Protocol', markSource: `${SI}: slug modelcontextprotocol, source https://github.com/modelcontextprotocol/docs/blob/573dc60c2e7aab2605b29d0bf27194aa7b02e4fb/logo/light.svg`, geometryLicence: 'CC0-1.0 (Simple Icons path data)',
      trademark: 'no published logo-use guideline found; trademark position unverified', checked: '2026-12-03', drawn: false, reason: NOT_DRAWN } },
  { id: 'agent-skill', label: 'Agent Skill', labelKo: '에이전트 스킬', aliases: ['skill', 'skills', 'agent skill', '스킬'], kind: 'semantic', glyph: 'skill', ...HOUSE },
  { id: 'agent', label: 'AI agent', labelKo: 'AI 에이전트', aliases: ['agent', 'agents', '에이전트'], kind: 'semantic', glyph: 'agent', ...HOUSE },
  { id: 'qmd', label: 'QMD (local Markdown search)', labelKo: 'QMD (로컬 마크다운 검색)', aliases: ['qmd', 'markdown search', '검색'], kind: 'semantic', glyph: 'search', ...HOUSE },
  { id: 'embedding', label: 'Embedding (vector)', labelKo: '임베딩 (벡터)', aliases: ['embedding', 'embeddings', 'vector', '임베딩', '벡터'], kind: 'semantic', glyph: 'vector', ...HOUSE },
  { id: 'rag', label: 'RAG (retrieval)', labelKo: 'RAG (검색 증강)', aliases: ['rag', 'retrieval', '검색 증강'], kind: 'semantic', glyph: 'database', ...HOUSE },
  { id: 'database', label: 'Database / store', labelKo: '데이터베이스', aliases: ['database', 'db', 'store', '저장소'], kind: 'semantic', glyph: 'database', ...HOUSE },
  { id: 'model', label: 'Model (LLM)', labelKo: '모델 (LLM)', aliases: ['model', 'llm', '모델'], kind: 'semantic', glyph: 'chip', ...HOUSE },
  { id: 'note', label: 'Note', labelKo: '노트', aliases: ['note', 'markdown', '노트', '메모'], kind: 'semantic', glyph: 'note', ...HOUSE },
  { id: 'info', label: 'Info', labelKo: '정보', aliases: ['info', '정보'], kind: 'semantic', glyph: 'info', ...HOUSE },
];
const norm = (s: string) => s.normalize('NFKC').toLowerCase().trim();
/** Ranked lookup over the static catalogue only (exact id/alias, then prefix, then substring). Max 8 results. */
export function searchIcons(query: string, limit = 8): IconEntry[] {
  const q = norm(query), max = Math.min(8, limit);
  if (!q) return ICON_CATALOG.slice(0, max);
  const score = (e: IconEntry) => {
    const keys = [e.id, e.label, e.labelKo, ...e.aliases].map(norm);
    if (keys.includes(q)) return 3;
    if (keys.some((k) => k.startsWith(q))) return 2;
    if (keys.some((k) => k.includes(q) || q.includes(k))) return 1;
    return 0;
  };
  return ICON_CATALOG.map((e) => [e, score(e)] as const).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).slice(0, max).map(([e]) => e);
}
