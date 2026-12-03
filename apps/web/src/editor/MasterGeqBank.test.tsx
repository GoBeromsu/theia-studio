import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MasterGeqBank } from './MasterGeqBank.tsx';
import { flatGeq } from '../../../../contracts/editor-master-eq.ts';

describe('MasterGeqBank', () => {
  it('renders 32 labelled range inputs with bounded gains and a bypass toggle', () => {
    const b = flatGeq(); b[18] = 3;
    const html = renderToStaticMarkup(<MasterGeqBank value={{ bands: b, bypass: true }} onChange={() => {}} />);
    expect(html.match(/type="range"/g)).toHaveLength(32);
    expect(html).toContain('aria-label="1k Hz"');
    expect(html).toContain('min="-12"'); expect(html).toContain('max="12"'); expect(html).toContain('step="0.5"');
    expect(html).toContain('is-bypassed');
  });
});
