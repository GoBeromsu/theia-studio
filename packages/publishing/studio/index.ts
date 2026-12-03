// packages/publishing/studio (WS5b): the C12 StudioDriver. Playwright on the dedicated Chrome profile, the URL
// allowlist, deterministic scripts with one agent-browser retry, the channel privacy re-check and the auto-dub
// confirmation rule. Selectors are UNVERIFIED until IC3 (selectors.ts).
export { assertVideoId, isAllowedDocument, isSessionExpiredUrl, studioUrl, STUDIO_ORIGIN, type StudioSection } from "./allowlist.ts";
export { persistentChrome, type ChromeProfileOptions, type PersistentChrome } from "./chrome.ts";
export {
  createStudioDriver,
  SessionExpired,
  type BoundStudioDriver,
  type StudioBrowser,
  type StudioDriverDeps,
  type StudioLog,
  type StudioRecorder,
  type StudioRunResult,
  type StudioSession,
} from "./driver.ts";
export { FALLBACK_OUTPUT_SCHEMA, describeTask, validateActions, FallbackRefused, type FallbackAction, type PageElement, type StudioWorker } from "./fallback.ts";
export { channelPrivacy, unapprovedChanges, type PrivacyChange, type PrivacySnapshot } from "./privacy.ts";
export { publishActionsRecorder, publishingStudioDriver, studioExecutor, STUDIO_ACTION_KINDS, type StudioWiring } from "./port.ts";
export { SCRIPTS, type StudioReadback } from "./scripts.ts";
export { SELECTORS } from "./selectors.ts";
