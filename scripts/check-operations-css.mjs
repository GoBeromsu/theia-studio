// Plain CSS is not Tailwind. Share the editor's declaration reader, but not its font/shadow policy.
import { checkCss } from './check-editor-css.mjs';

// These are data marks or theme-independent picture pixels, not ordinary button/field colours.
// Match full path and property, never all declarations in a file or an entire :root block.
const shell = 'apps/web/src/styles.css';
const dataInk = new Set(['--yellow', '--blue', '--orange', '--grey', '--op-mark-series', '--op-mark-positive', '--op-mark-negative', '--op-mark-ink', '--op-mark-track']);
const picture = new Set(['.record-video, .record-image', '.media-row video', '.draft-video video', '.modal video']);
export function checkOperationsCss(file, css) {
  return checkCss(file, css, []).filter(e => {
    if (e.rule !== 'raw-color') return false;
    if (file === shell && e.selector === ':root' && (dataInk.has(e.prop) || ['--shadow','--op-scrim'].includes(e.prop))) return false;
    if (file === shell && picture.has(e.selector) && e.prop === 'background' && e.value === '#000') return false;
    // The motion preset's dim mask is a preview of the effect, not interface chrome.
    if (file === 'apps/web/src/tool-settings.css' && e.selector === '.m-highlight-dim' && e.prop === 'fill' && e.value === 'rgba(0, 0, 0, 0.45)') return false;
    return true;
  });
}
