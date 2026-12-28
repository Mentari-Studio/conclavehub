/**
 * @fileoverview Settings page: the menu on the left and the tab that is open. Every tab is its own file in this folder.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, PageHead, usePageAction } from '../page-controls.js';
import { BASE, link } from '../router.js';
import { AgentsStep } from '../wizard/agents-step.js';
import { ComputersStep } from '../wizard/computers-step.js';
import { ModelsStep } from '../wizard/models-step.js';
import { ProfileStep } from '../wizard/profile-step.js';
import { SettingList, SettingRow, SettingSection } from '../settings-ui.js';
import { SafetySettings } from '../safety.js';
import { AdminUsersSettings } from './users.js';
import { ChannelsSettings } from './channels.js';
import { CronSettings } from './automations.js';
import { DoctorSettings } from './system-health.js';
import { EmbeddingSettingsPanel, LocalModelAdvisorPanel } from './local-models.js';
import { McpIntegrationsSettings } from './integrations.js';
import {
  PRO_SETTINGS_GROUPS,
  PRO_SETTINGS_LEADS,
  PRO_SETTINGS_TABS,
  ProLicensePanel,
  renderProSettingsTab,
} from '../pro-panels.js';
import { SideNav, useQueryTab } from '../pages/shared.js';
import { Appearance } from './appearance.js';
import { CreditsBalance } from '../pages/usage.js';
import { ModelPrioritySettings } from './model-priority.js';
import { VoiceSettings } from './voice.js';
import { PrivacySettings } from './privacy.js';
import { RemoteAccess } from './remote-access.js';
import { Backups } from './backups.js';
import { AnnouncementSettings } from './announcement.js';
import { NotifySettings } from './notifications.js';
import { LicenseSettings } from './license.js';
import { AuditLogSettings } from './audit-log.js';
import { CustomEmojiSettings } from './custom-emoji.js';
import { GroupsSettings } from './groups.js';
import { MailServerSettings } from './email.js';
import * as proPanels from '../pro-panels.js';

const SETTINGS_GROUPS = [
  ['You', ['Your profile', 'Notifications']],
  ['AI & Agents', ['Coding CLIs', 'Model Providers', 'Model priority', 'MCP & IDEs', 'Automations', 'Voice']],
  ['Connections', ['Computers', 'Remote access', 'Messaging apps']],
  ['Workspace', ['Announcement', 'Custom emoji', 'Users', 'Groups', 'Email server']],
  ['Security & Privacy', ['Safety', 'Privacy', 'Backups', 'Audit log']],
  ['System', ['License', 'System health', 'Setup']],
];

/** Old tab names still in links and bookmarks. */
const SETTINGS_TAB_ALIASES = {
  'AI Engines': 'Coding CLIs',
  Models: 'Model Providers',
  Channels: 'Messaging apps',
  Appearance: 'Your profile',
};

/** 24x24 line icons, one per tab; a Pro tab brings its own through PRO_SETTINGS_ICONS. */
const SETTINGS_ICONS = {
  'Your profile': 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  Notifications: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  'Coding CLIs': 'M4 17l6-6-6-6M12 19h8',
  'Model Providers': 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  'Model priority': 'M10 6h11M10 12h11M10 18h11M4 4v4M3 8h2M3 11h3l-3 3h3M3 16h3v4H3',
  'MCP & IDEs': 'M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5',
  Automations: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 6v6l4 2',
  Voice: 'M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3M19 11a7 7 0 0 1-14 0M12 18v4',
  Computers: 'M3 4h18v12H3zM8 20h8M12 16v4',
  'Remote access': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M2 12h20M12 2c6 6 6 14 0 20M12 2c-6 6-6 14 0 20',
  'Messaging apps': 'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5',
  Announcement: 'M3 11l15-6v14L3 13zM7 14.5V19a2 2 0 0 0 4 0v-3M21 10v4',
  'Custom emoji': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01',
  Users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M19 8v6M22 11h-6',
  Groups:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  'Email server': 'M3 5h18v14H3zM3 6l9 7 9-7',
  Safety: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10M9 12l2 2 4-4',
  Privacy: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  Backups: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  'Audit log': 'M14 2H6v20h12V6zM14 2v4h4M9 12h6M9 16h6',
  License: 'M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12M8.5 14L7 22l5-3 5 3-1.5-8',
  'System health': 'M22 12h-4l-3 9L9 3l-3 9H2',
  Setup: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
};

const SETTINGS_ICON_FALLBACK = 'M12 2l9 5v10l-9 5-9-5V7z';

const SETTINGS_LEADS = {
  'Your profile': 'Your name, your avatar, and how ConclaveHub looks for you.',
  Notifications: 'What reaches you, and where.',
  'Coding CLIs': 'The programs that run your agents on this computer.',
  'Model Providers': 'Where your agents get their models: your plans, free services, or your own keys.',
  'Model priority': 'Which models your agents try first, and what they fall back to.',
  'MCP & IDEs': 'Give your agents extra tools, or use ConclaveHub from your code editor.',
  Automations: 'Things that happen by themselves: on a schedule, or in the background.',
  Voice: 'Talk instead of typing in the message box.',
  Computers: 'The computers your agents can run on.',
  'Remote access': 'Open ConclaveHub from your phone or another computer.',
  'Messaging apps': 'Get messages from your agents, and answer them, in the app you already use.',
  Announcement: 'A banner everyone sees at the top of the app.',
  'Custom emoji': 'Your own emoji for messages and reactions.',
  Users: 'Who can sign in, and what they may do.',
  Groups: 'Mention several people at once with one name.',
  'Email server': 'The mail server that sends notifications and invitations.',
  Safety: 'What agents may not do, and how to stop them.',
  Privacy: 'What you share with us, and what stays on this computer.',
  Backups: 'Save a copy of your data, or restore one.',
  'Audit log': 'Who changed which admin setting, and when.',
  License: 'The edition you use, and what the others add.',
  'System health': 'Is everything working? See it here, and restart if needed.',
  Setup: 'Go through the first setup again. Nothing is deleted; every step can be skipped.',
};

function ChangePasswordCard() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const action = usePageAction();

  const submit = (e) => {
    e.preventDefault();
    action.run('Saving password…', async () => {
      if (newPassword.length < 8) throw new Error('New password must be at least 8 characters.');
      if (newPassword !== confirm) throw new Error('New passwords do not match.');
      await actionRequest(
        'api/me/password',
        { method: 'POST', body: { currentPassword, newPassword } },
        'Check your current password and try again.'
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirm('');
      return 'Password changed. Other devices were signed out.';
    });
  };

  return html`<${SettingSection}
    title="Change password"
    text="Updates your password and signs out your other devices."
  >
    <form class="pg-box stack" onSubmit=${submit}>
      <div class="pg-form-grid">
        <div class="field">
          <label for="prof-cur-pw">Current password</label>
          <input
            id="prof-cur-pw"
            type="password"
            autocomplete="current-password"
            required
            value=${currentPassword}
            onInput=${(e) => setCurrentPassword(e.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for="prof-new-pw">New password</label>
          <input
            id="prof-new-pw"
            type="password"
            autocomplete="new-password"
            minlength="8"
            required
            value=${newPassword}
            onInput=${(e) => setNewPassword(e.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for="prof-cnf-pw">Confirm new password</label>
          <input
            id="prof-cnf-pw"
            type="password"
            autocomplete="new-password"
            minlength="8"
            required
            value=${confirm}
            onInput=${(e) => setConfirm(e.currentTarget.value)}
          />
        </div>
      </div>
      <div class="pg-actions form-actions">
        <button type="submit" class="btn primary" disabled=${!!action.busy}>Save password</button>
      </div>
      <${ActionStatus} action=${action} />
    </form>
  <//>`;
}

export function SettingsPage({ me, multiUser }) {
  const [navFilter, setNavFilter] = useState('');
  const allGroups = [...SETTINGS_GROUPS, ...PRO_SETTINGS_GROUPS];
  const allSettings = allGroups.flatMap(([, items]) => items);
  const icons = { ...SETTINGS_ICONS, ...proPanels.PRO_SETTINGS_ICONS };
  const proTabSet = new Set(PRO_SETTINGS_TABS);
  // A non-admin (multi-user, Pro) only has their own settings; the rest are admin routes.
  const visible = allSettings.filter((t) =>
    t === 'Audit log' || t === 'Users' || t === 'Groups' || t === 'Email server' || t === 'Announcement'
      ? multiUser && me.role === 'admin'
      : proTabSet.has(t)
        ? me.role === 'admin'
        : me.role === 'admin' || ['Your profile', 'Notifications', 'Safety'].includes(t)
  );
  const rawParam = new URLSearchParams(location.search).get('tab');
  const aliased = rawParam && SETTINGS_TAB_ALIASES[rawParam] ? SETTINGS_TAB_ALIASES[rawParam] : null;
  const [tab, setTab] = useQueryTab('tab', aliased || 'Your profile', visible);
  const visibleSet = new Set(visible);
  const q = navFilter.trim().toLowerCase();
  const filteredGroups = allGroups
    .map(([heading, items]) => [
      heading,
      items.filter(
        (t) =>
          visibleSet.has(t) &&
          (!q ||
            t.toLowerCase().includes(q) ||
            heading.toLowerCase().includes(q) ||
            (SETTINGS_LEADS[t] ?? PRO_SETTINGS_LEADS[t] ?? '').toLowerCase().includes(q))
      ),
    ])
    .filter(([, shown]) => shown.length > 0);
  return html`<div class="pg-two pg-settings-frame">
    <${SideNav} label="Settings sections" title="Settings">
      <input
        class="pg-nav-search"
        type="search"
        placeholder="Filter settings…"
        aria-label="Filter settings"
        value=${navFilter}
        onInput=${(e) => setNavFilter(e.currentTarget.value)}
      />
      ${filteredGroups.length === 0 && q && html`<p class="meta st-nav-empty">No matching settings.</p>`}
      ${filteredGroups.map(
        ([heading, shown]) =>
          html`<div class="pg-nav-group" key=${heading}>
            <div class="pg-nav-heading">${heading}</div>
            <ul class="pg-nav-list plain-list plain">
              ${shown.map(
                (t) =>
                  html`<li key=${t}>
                    <button
                      class=${t === tab ? 'on' : ''}
                      aria-current=${t === tab ? 'true' : undefined}
                      onClick=${() => setTab(t)}
                    >
                      <svg class="pg-nav-ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                        <path d=${icons[t] ?? SETTINGS_ICON_FALLBACK} />
                      </svg>
                      ${t}
                    </button>
                  </li>`
              )}
            </ul>
          </div>`
      )}
    <//>
    <main class="pg-main pg-settings">
      <${PageHead} title=${tab} lead=${SETTINGS_LEADS[tab] ?? PRO_SETTINGS_LEADS[tab] ?? null}> <//>
      <div class="field pg-section-picker">
        <label for="settings-picker">Settings section</label>
        <select id="settings-picker" data-no-dirty value=${tab} onChange=${(e) => setTab(e.currentTarget.value)}>
          ${allGroups.map(([heading, items]) => {
            const shown = items.filter((item) => visibleSet.has(item));
            return (
              shown.length > 0 &&
              html`<optgroup key=${heading} label=${heading}>
                ${shown.map((item) => html`<option key=${item} value=${item}>${item}</option>`)}
              </optgroup>`
            );
          })}
        </select>
      </div>
      ${tab === 'Your profile' &&
      html`<${ProfileStep} me=${me} onSaved=${() => {}} /> <${Appearance} /> ${multiUser && html`<${ChangePasswordCard} />`}`}
      ${tab === 'Coding CLIs' && html`<${AgentsStep} />`}
      ${tab === 'Model Providers' &&
      html`<div class="stack">
        <${CreditsBalance} />
        <${ModelsStep} />
        <${LocalModelAdvisorPanel} />
        <details class="st-more">
          <summary>Advanced: memory search embeddings</summary>
          <div class="stack"><${EmbeddingSettingsPanel} /></div>
        </details>
      </div>`}
      ${tab === 'Model priority' && html`<${ModelPrioritySettings} />`}
      ${tab === 'MCP & IDEs' && html`<${McpIntegrationsSettings} />`}
      ${tab === 'Automations' && html`<${CronSettings} />`} ${tab === 'Messaging apps' && html`<${ChannelsSettings} />`}
      ${tab === 'Voice' && html`<${VoiceSettings} />`} ${tab === 'Privacy' && html`<${PrivacySettings} />`}
      ${tab === 'Computers' && html`<${ComputersStep} />`} ${tab === 'Remote access' && html`<${RemoteAccess} />`}
      ${tab === 'Backups' && html`<${Backups} />`}
      ${tab === 'Safety' && html`<${SafetySettings} admin=${me.role === 'admin'} />`}
      ${tab === 'Announcement' && html`<${AnnouncementSettings} me=${me} />`}
      ${tab === 'Notifications' && html`<${NotifySettings} />`}
      ${tab === 'License' && html`<${ProLicensePanel ?? LicenseSettings} />`}
      ${tab === 'Audit log' && html`<${AuditLogSettings} />`}
      ${tab === 'Custom emoji' && html`<${CustomEmojiSettings} />`}
      ${tab === 'Users' && html`<${AdminUsersSettings} />`} ${tab === 'Groups' && html`<${GroupsSettings} />`}
      ${tab === 'Email server' && html`<${MailServerSettings} />`}
      ${tab === 'System health' && html`<${DoctorSettings} />`}
      ${tab === 'Setup' &&
      html`<${SettingList}>
        <${SettingRow} title="Setup guide" text="The same steps as on the first day. Your agents and settings stay.">
          <a class="btn small primary" href=${BASE + 'setup'} onClick=${link('/setup')}>Open setup</a>
        <//>
      <//>`}
      ${renderProSettingsTab(tab, { me, multiUser })}
    </main>
  </div>`;
}
