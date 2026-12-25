/**
 * @fileoverview The bar on top of every page: search, usage, help and the announcement.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { BASE, link } from '../router.js';
import { EditionTag, ProBanner } from '../pro-panels.js';
import { SafetyNetPill } from '../safety.js';
import { PhoneNav } from './phone-nav.js';
import { UsageMenu } from './usage-menu.js';
import { HelpMenu } from './help-menu.js';
import { MeMenu } from './me-menu.js';

/** The admin's banner for everyone, under the header; each person can close it (per device, per text). */
function AnnouncementBar() {
  const [a, setA] = useState(null);
  const [gone, setGone] = useState(() => localStorage.getItem('conclavehub-announce-closed') ?? '');
  useEffect(() => {
    api('api/announcement').then((r) => r.ok && setA(r.json.data));
  }, []);
  if (!a || gone === String(a.at)) return null;
  return html`<div class="announce" role="status">
    <span class="grow">${a.text}</span>
    <button
      class="icon-btn"
      aria-label="Close the announcement"
      title="Close"
      onClick=${() => {
        localStorage.setItem('conclavehub-announce-closed', String(a.at));
        setGone(String(a.at));
      }}
    >
      ×
    </button>
  </div>`;
}

/** The 44px global header every signed-in page shares: brand, an optional centre (the search), help and you. */
export function GlobalHeader({ me, shell, children }) {
  return html`<header class="g-head">
      <${PhoneNav} badges=${shell?.badges} admin=${me?.role === 'admin'} />
      <a class="g-brand" href=${BASE + 'home'} onClick=${link('/home')}
        ><img src="conclavehub/logo.png" alt="" width="22" height="22" />Conclave<span>Hub</span><${EditionTag}
      /></a>
      ${children}
      <div class="g-right">
        <${SafetyNetPill} />
        <${UsageMenu} />
        <${HelpMenu} me=${me} />
        <${MeMenu} me=${me} shell=${shell} />
      </div>
    </header>
    <${ProBanner} me=${me} />
    <${AnnouncementBar} />`;
}
