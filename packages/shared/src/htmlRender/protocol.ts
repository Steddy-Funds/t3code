export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "t3/notifications/shortcuts";
export const KEY_DOWN_METHOD = "t3/notifications/keydown";
export const OPEN_IMAGE_METHOD = "t3/notifications/open-image";
export const COMPOSER_FILL_METHOD = "t3/notifications/composer-fill";
export const COMPOSER_FILL_LIMIT_METHOD = "t3/notifications/composer-fill-limit";
export const COMPOSER_PANEL_ERROR_METHOD = "t3/notifications/composer-panel-error";
export const COMMENT_PART_METHOD = "t3/notifications/comment-part";

export const COMMENT_PART_FRAGMENT_KEY = "t3-comment-parts";
export const COMMENT_PART_LIMIT = 200;
export const COMMENT_QUOTE_LIMIT = 1_000;
export const HTML_RENDER_MAX_COMPOSER_FILL_CHARS = 50_000;

export const THEME_FRAGMENT_KEY = "t3-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";

export const COMPOSER_PANEL_FRAGMENT_KEY = "t3-composer-panel";

export const FILE_PREVIEW_SCROLL_METHOD = "t3/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "t3/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "t3/notifications/file-preview-scroll-restored";
