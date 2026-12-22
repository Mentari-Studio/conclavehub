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

export function ProBanner() {
  return null;
}

export function SessionCollabBar() {
  return null;
}
