/** Dev-only page for the kit: http://localhost:5173/src/editor/ui/demo/index.html?theme=grey&open=dialog
 * It loads the legacy stylesheet on purpose, so the kit is seen under the same element rules as in the app. Not part of the build. */
import { createRoot } from 'react-dom/client';
import '../../../styles.css';
import '../../tokens.css';
import '../../studio.css';
import { UIProvider } from '../index.ts';
import { KitDemo, type DemoOpen } from './KitDemo.tsx';

const q = new URLSearchParams(location.search);
createRoot(document.getElementById('root')!).render(
  <div className="ed-app" data-theme={q.get('theme') === 'grey' ? 'grey' : 'dark'}>
    <UIProvider>
      <KitDemo open={(q.get('open') ?? undefined) as DemoOpen} />
    </UIProvider>
  </div>,
);
