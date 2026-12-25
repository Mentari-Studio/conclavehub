/**
 * @fileoverview Community Edition extension seam for Pro-only UI panels.
 *
 * Community Edition is single-owner AGPL-3.0 and exports empty no-ops here.
 * Commercial Pro builds overlay this file with gated panels in `conclavehub-pro/`.
 */
export const PRO_SETTINGS_GROUPS = [];
export const PRO_SETTINGS_TABS = [];
export const PRO_SETTINGS_LEADS = {};

export function renderProSettingsTab() {
  return null;
}

/** Pro shows the license form here; Community Edition keeps its own License page. */
export const ProLicensePanel = null;

/** Pro puts its tag next to the logo; Community Edition has none. */
export function EditionTag() {
  return null;
}

export function ProBanner() {
  return null;
}

export function SessionCollabBar() {
  return null;
}

/** Pro picks a person of the workspace to write to; Community Edition has one user. */
export const NewDirectMessage = null;

/** Pro says who can read a conversation with the person `name`. */
export function directMessageNote(_name) {
  return '';
}
