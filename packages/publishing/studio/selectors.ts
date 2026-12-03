// Studio editor selectors of the deterministic scripts. UNVERIFIED: S4 could not open a logged-in Studio (no
// dedicated profile, no private video id), so every selector below is a guess from Studio's public UI naming
// (contracts/spikes/S4.md section 3) and is exercised only against the local fake Studio page
// (testing/fake-studio.ts). IC3 must confirm or replace each one on a private test video (see README in the
// WS5b DONE commit: "what IC3 must check").
export const SELECTORS = {
  edit: {
    /** "Show more" on the details page, reveals the related video field. */
    showMore: "#toggle-button",
    /** Page-level Save of the details page. */
    save: "#save",
    endScreen: {
      open: "#endscreen-editor-link",
      dialog: "ytve-endscreen-editor",
      clear: "#endscreen-clear",
      kind: "#endscreen-element-kind",
      target: "#endscreen-element-target",
      add: "#endscreen-add-element",
      element: ".endscreen-element",
      save: "#endscreen-save",
    },
    related: {
      field: "ytcp-video-metadata-related-video",
      input: "ytcp-video-metadata-related-video input",
    },
    testCompare: {
      open: "#test-compare-button",
      dialog: "ytcp-thumbnail-test-compare",
      files: "ytcp-thumbnail-test-compare input[type=file]",
      item: "ytcp-thumbnail-test-compare .test-compare-thumbnail",
      save: "#test-compare-save",
    },
  },
  comments: {
    comment: "ytcp-comment",
    text: "#content-text",
    menu: "ytcp-icon-button#action-menu-button",
    pinItem: "tp-yt-paper-item[test-id=pin]",
    confirm: "#confirm-button",
    pinnedBadge: "#pinned-comment-badge",
  },
  translations: {
    row: (language: string) => `ytgn-video-translation-row[data-language="${language}"]`,
    thumbnailButton: ".thumbnail-button",
    thumbnailFile: "input[type=file]",
    thumbnailSet: ".thumbnail-set",
    autoDubToggle: "#auto-dub-toggle",
    autoDubLanguage: ".auto-dub-language",
    autoDubSave: "#auto-dub-save",
  },
} as const;
