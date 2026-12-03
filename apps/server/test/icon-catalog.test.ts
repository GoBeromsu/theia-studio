import { describe, expect, it } from 'vitest';
import { EXPLAINER_ICON_IDS, iconRects } from '../../../contracts/editor-motion.ts';
import { ICON_CATALOG, searchIcons } from '../src/editor/icon-catalog.ts';
import { glossaryTools } from '../src/editor/glossary-tools.ts';

describe('icon catalogue', () => {
  it('every entry draws a checked-in glyph and carries provenance; brands are recorded, never drawn', () => {
    const ids = new Set<string>();
    for (const e of ICON_CATALOG) {
      expect(ids.has(e.id)).toBe(false); ids.add(e.id);
      expect(EXPLAINER_ICON_IDS).toContain(e.glyph); expect(iconRects(e.glyph).length).toBeGreaterThan(0);
      expect(e.source).toBeTruthy(); expect(e.licence).toBeTruthy(); expect(e.kind).toBe('semantic');
      if (e.brand) { expect(e.brand.drawn).toBe(false); expect(e.brand.markSource).toMatch(/simple-icons/); expect(e.brand.checked).toMatch(/^\d{4}-\d\d-\d\d$/); }
    }
    expect(JSON.stringify(ICON_CATALOG)).not.toMatch(/<svg|<script|javascript:/i);
  });
  it.each([['Obsidian', 'obsidian', 'note'], ['MCP', 'mcp', 'chip'], ['skill', 'agent-skill', 'skill'], ['QMD', 'qmd', 'search'], ['embedding', 'embedding', 'vector'], ['임베딩', 'embedding', 'vector']])('%s -> %s', (q, id, glyph) => {
    expect(searchIcons(q)[0]).toMatchObject({ id, glyph });
  });
  it('search_icons tool is read-only, bounded and offline', async () => {
    const tool = glossaryTools('/nowhere').find((t) => t.name === 'search_icons')!;
    expect(tool.readOnly).toBe(true);
    const r = await tool.handler({ query: 'obsidian' }) as { results: { icon: string; kind: string; brand?: { drawn: boolean } }[] };
    expect(r.results[0]).toMatchObject({ icon: 'note', kind: 'semantic', brand: { drawn: false } });
    expect(((await tool.handler({ query: 'zzzz' })) as { results: unknown[] }).results).toEqual([]);
    await expect(tool.handler({ query: 'x'.repeat(61) })).rejects.toThrow();
  });
});
