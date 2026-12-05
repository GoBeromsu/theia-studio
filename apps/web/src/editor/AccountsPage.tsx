import { ArrowLeft, UserRound } from 'lucide-react';
import { ProviderAccounts, accountsCopy } from './ProviderAccounts.tsx';
import { SettingsPage } from './SettingsShell.tsx';
import { useTheiaLocale } from './theiaLocale.ts';
import { UIProvider } from './ui/index.ts';
import './theme.ts';
import './tokens.css';
import './studio.css';

/** A bookmarkable account page that never mounts a timeline, creates an empty project, or looks up footage.
 * It uses the settings layout (section list left, page right); the other sections need an open editor, so the list
 * shows only this page and a way back. Settings > Connected accounts uses the same panel and owner-only API. */
export default function AccountsPage() {
  const { t } = useTheiaLocale();
  const copy = accountsCopy(t);
  return <div className="ed-app" data-testid="account-landing"><UIProvider>
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <nav aria-label={t('설정 항목', 'Settings sections')} data-ui="settings-nav"
        className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-2 md:w-52 md:flex-col md:items-stretch md:gap-px md:border-r md:border-b-0 md:py-3">
        <a href="/" className="inline-flex h-(--h-ctl) items-center gap-1.5 rounded-md px-2 text-sm text-fg-2 outline-none hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-4">
          <ArrowLeft aria-hidden="true" />{t('편집기로', 'Back to editor')}
        </a>
        <div aria-hidden="true" className="hidden px-2 pt-4 pb-1 text-xs font-medium text-fg-3 md:block">{t('개인', 'Personal')}</div>
        <a href="/editor/accounts" aria-current="page" className="inline-flex h-(--h-ctl) items-center gap-1.5 rounded-md bg-selected px-2 text-sm font-medium text-selected-fg outline-none focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-4">
          <UserRound aria-hidden="true" />{copy.title}
        </a>
      </nav>
      <main className="min-h-0 flex-1 overflow-auto bg-background" data-testid="account-page-panel">
        <SettingsPage level={1} title={copy.title} description={copy.intro}>
          <ProviderAccounts standalone embedded />
        </SettingsPage>
      </main>
    </div>
  </UIProvider></div>;
}
