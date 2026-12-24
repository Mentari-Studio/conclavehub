/**
 * @fileoverview Paints the chosen theme before the page shows (a classic script in <head>, so there is no
 * flash of the light theme). The choice lives in Settings → Appearance (`conclavehub-appearance`.theme):
 * 'light', 'dark' or 'system'. appearance.js applies a change made there; this file follows the system setting.
 */
(function () {
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    let theme = 'light';
    try {
      theme = JSON.parse(localStorage.getItem('conclavehub-appearance') || '{}').theme || 'light';
    } catch {
      /* unreadable: light */
    }
    document.documentElement.dataset.theme = theme === 'system' ? (dark.matches ? 'dark' : 'light') : theme;
  };
  apply();
  dark.addEventListener('change', apply);
  window.addEventListener('storage', (e) => e.key === 'conclavehub-appearance' && apply());
})();
