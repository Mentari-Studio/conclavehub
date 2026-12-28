/**
 * @fileoverview Settings, MCP and plugins.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, LoadStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet, Toggle } from '../settings-ui.js';
import { CodeCopyBox, enc, useFetch } from './shared.js';

const MCP_PRESETS = [
  ['Linear', 'linear', 'https://mcp.linear.app/mcp'],
  ['Notion', 'notion', 'https://mcp.notion.com/mcp'],
  ['GitHub', 'github', 'https://api.githubcopilot.com/mcp/'],
];

export function McpIntegrationsSettings() {
  const [catalog, reloadCatalog] = useFetch('api/mcp-catalog');
  const [settings, reloadSettings] = useFetch('api/settings');
  const syncEnabled = settings?.mcpSyncEnabled === true;
  const [syncPreview, reloadSync] = useFetch(syncEnabled ? 'api/mcp-sync' : null, [syncEnabled]);
  const [mcpInfo] = useFetch('api/mcp/info');
  const action = usePageAction();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [transport, setTransport] = useState('http');
  const [open, setOpen] = useState('');
  useEffect(() => void (open && action.clear()), [open]);
  const [authHeader, setAuthHeader] = useState('');

  const toggleSyncEnabled = (enabled) =>
    action.run(enabled ? 'Enabling Cross-CLI MCP sync…' : 'Disabling Cross-CLI MCP sync…', async () => {
      await actionRequest('api/settings', { method: 'PUT', body: { mcpSyncEnabled: enabled } });
      await reloadSettings();
      return enabled ? 'Cross-CLI MCP sync enabled.' : 'Cross-CLI MCP sync disabled.';
    });

  const servers = Array.isArray(catalog?.servers) ? catalog.servers : Array.isArray(catalog) ? catalog : [];
  const mcpJsonSnippet = mcpInfo
    ? JSON.stringify(
        {
          mcpServers: {
            conclavehub: mcpInfo.endpoint
              ? { url: mcpInfo.endpoint }
              : { command: 'npx', args: ['-y', 'conclavehub', 'mcp'] },
          },
        },
        null,
        2
      )
    : '';

  const addRemote = (e) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) return;
    void action.run('Adding…', async () => {
      const headers = authHeader.trim() ? { Authorization: authHeader.trim() } : undefined;
      await actionRequest(
        'api/mcp-catalog',
        {
          method: 'POST',
          body: { name: name.trim(), transport, url: url.trim(), ...(headers ? { headers } : {}) },
        },
        'Check the name and the address (it starts with https://).'
      );
      setName('');
      setUrl('');
      setAuthHeader('');
      await reloadCatalog();
      setOpen('');
      return "Added. Now choose who may use it, on the agent's page.";
    });
  };

  const removeServer = async (serverName) =>
    (await uiConfirm(`Remove “${serverName}”? Agents can no longer use it.`)) &&
    action.run(`Removing ${serverName}…`, async () => {
      await actionRequest(`api/mcp-catalog/${enc(serverName)}`, { method: 'DELETE' });
      await reloadCatalog();
      return `Removed "${serverName}".`;
    });

  const applySync = () =>
    action.run('Syncing MCP configs across CLIs…', async () => {
      await actionRequest('api/mcp-sync', { method: 'POST' }, 'MCP sync failed.');
      await reloadSync();
      return 'Synced MCP server configs across installed CLIs.';
    });

  return html`${!open && html`<${ActionStatus} action=${action} />`}
    <${SettingSection}
      title="Tools for your agents"
      text="A tool lets agents use another service, such as Notion or GitHub. Choose who may use it on the agent's page."
      action=${html`<button type="button" class="btn small primary" onClick=${() => setOpen('add')}>
        Add a tool
      </button>`}
    >
      <${LoadStatus} value=${catalog} />
      ${catalog && servers.length === 0 && html`<p class="pg-none">No tools yet.</p>`}
      ${servers.length > 0 &&
      html`<${SettingList}>
        ${servers.map(
          (s) =>
            html`<${SettingRow}
              key=${s.name}
              title=${s.name}
              text=${s.source === 'remote' ? 'Added here' : `Found in ${s.sourceLabel || 'a coding CLI'}`}
            >
              ${s.source === 'remote'
                ? html`<button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => removeServer(s.name)}
                  >
                    Remove
                  </button>`
                : html`<span class="meta mono st-clip" title=${s.url || s.command || ''}
                    >${s.url || s.command || ''}</span
                  >`}
            <//>`
        )}
      <//>`}
    <//>

    <${SettingSection} title="Use ConclaveHub in another app">
      <${SettingList}>
        <${SettingRow} title="Cursor or Claude Desktop" text="Let that app work with your agents and tasks.">
          <button type="button" class="btn small" onClick=${() => setOpen('mcp')}>Show how</button>
        <//>
        <${SettingRow} title="VS Code, Zed or JetBrains" text="Talk to ConclaveHub from your code editor.">
          <button type="button" class="btn small" onClick=${() => setOpen('acp')}>Show how</button>
        <//>
      <//>
    <//>

    <details class="st-more">
      <summary>Advanced</summary>
      <${SettingList}>
        <${SettingRow}
          title="Same tools in every coding CLI"
          text=${`Copies your tools into the settings files of ${
            (syncPreview?.targets ?? []).map((t) => t.label || t.id).join(', ') || 'Claude Code, Codex and the others'
          }.`}
        >
          ${syncEnabled &&
          html`<button type="button" class="btn small" disabled=${!!action.busy} onClick=${applySync}>
            Copy now
          </button>`}
          <${Toggle}
            label="Same tools in every coding CLI"
            checked=${syncEnabled}
            disabled=${!settings || !!action.busy}
            onChange=${toggleSyncEnabled}
          />
        <//>
        <${LocalPluginsPanel} />
      <//>
    </details>

    ${open === 'add' &&
    html`<${Sheet} title="Add a tool" onClose=${() => setOpen('')}>
      <p class="meta">
        The service gives you an address for MCP, often under “Integrations” or “MCP” in its help pages.
      </p>
      <div class="pg-actions">
        <span class="meta">Quick fill:</span>
        ${MCP_PRESETS.map(
          ([label, presetName, presetUrl]) =>
            html`<button
              key=${presetName}
              type="button"
              class="chip"
              onClick=${() => {
                setName(presetName);
                setUrl(presetUrl);
              }}
            >
              ${label}
            </button>`
        )}
      </div>
      <form class="stack" onSubmit=${addRemote}>
        <div class="field">
          <label for="mcp-name">Name</label>
          <input
            id="mcp-name"
            placeholder="linear"
            value=${name}
            onInput=${(e) => setName(e.currentTarget.value)}
            required
          />
        </div>
        <div class="field">
          <label for="mcp-url">Address</label>
          <input
            id="mcp-url"
            type="url"
            placeholder="https://mcp.example.com/mcp"
            value=${url}
            onInput=${(e) => setUrl(e.currentTarget.value)}
            required
          />
        </div>
        <div class="field">
          <label for="mcp-hdr">Key (only if the service gave you one)</label>
          <input
            id="mcp-hdr"
            type="password"
            placeholder="Bearer …"
            value=${authHeader}
            onInput=${(e) => setAuthHeader(e.currentTarget.value)}
          />
          <span class="hint">Sent as the Authorization header, and stored encrypted.</span>
        </div>
        <details class="st-more">
          <summary>Advanced</summary>
          <div class="field">
            <label for="mcp-tr">Connection type</label>
            <select id="mcp-tr" value=${transport} onChange=${(e) => setTransport(e.currentTarget.value)}>
              <option value="http">Streamable HTTP (usual)</option>
              <option value="sse">SSE (older services)</option>
            </select>
          </div>
        </details>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy}>${action.busy || 'Add'}</button>
        </div>
      </form>
    <//>`}
    ${open === 'mcp' &&
    html`<${Sheet} title="Cursor or Claude Desktop" onClose=${() => setOpen('')}>
      <${LoadStatus} value=${mcpInfo} />
      ${mcpInfo &&
      html`<p>In the other app, add a new MCP server and paste one of these.</p>
        <${CodeCopyBox} label="If it asks for an address" value=${mcpInfo.endpoint} />
        <${CodeCopyBox} label="If it asks for a command" value=${mcpInfo.stdioCommand} />
        <${CodeCopyBox} label="Ready-to-paste mcp.json snippet" value=${mcpJsonSnippet} />`}
    <//>`}
    ${open === 'acp' &&
    html`<${Sheet} title="VS Code, Zed or JetBrains" onClose=${() => setOpen('')}>
      <${LoadStatus} value=${mcpInfo} />
      ${mcpInfo &&
      html`<p>In your editor, add an agent server (ACP) with this command.</p>
        <${CodeCopyBox} label="Command" value=${mcpInfo.acpCommand} />`}
    <//>`}`;
}

function LocalPluginsPanel() {
  const [data, reload] = useFetch('api/plugins');
  const [open, setOpen] = useState(false);
  const action = usePageAction();
  const enabled = !!data?.config?.enabled;
  const plugins = Array.isArray(data?.plugins) ? data.plugins : [];

  const toggleEnabled = (next) =>
    action.run(next ? 'Enabling local plugins…' : 'Disabling local plugins…', async () => {
      await actionRequest(
        'api/plugins/config',
        { method: 'PUT', body: { enabled: next } },
        'Could not update plugins.'
      );
      await reload();
      return next ? 'Local JS plugins enabled (approved hashes only).' : 'Local JS plugins disabled.';
    });

  const approve = (file) =>
    action.run(`Approving ${file}…`, async () => {
      await actionRequest('api/plugins/approve', { method: 'POST', body: { file } }, 'Could not approve plugin.');
      await reload();
      return `Pinned SHA-256 hash for ${file}.`;
    });

  return html`<${SettingRow}
      title="Your own plugins"
      text="Small programs (.mjs) that watch or change what tools do. None runs before you approve it."
    >
      <button type="button" class="btn small" onClick=${() => setOpen(true)}>Details</button>
      <${Toggle}
        label="Your own plugins"
        checked=${enabled}
        disabled=${!data || !!action.busy}
        onChange=${toggleEnabled}
      />
    <//>
    ${open &&
    html`<${Sheet} title="Your own plugins" onClose=${() => setOpen(false)}>
      <p>
        Put <code>.mjs</code> files in <code class="mono">${data?.dir || '~/.conclavehub/plugins'}</code>. If a file
        changes later, you must approve it again.
      </p>
      ${plugins.length === 0
        ? html`<p class="pg-none">No plugins in that folder.</p>`
        : html`<div class="pg-table-wrap">
            <table class="pg-data-table">
              <thead>
                <tr>
                  <th>Plugin file</th>
                  <th>SHA-256</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                ${plugins.map(
                  (p) =>
                    html`<tr key=${p.file}>
                      <td class="mono">${p.file}${p.name ? ` (${p.name})` : ''}</td>
                      <td class="mono trunc" title=${p.sha256}>${p.sha256.slice(0, 14)}…</td>
                      <td>
                        <span class=${'badge' + (p.approved ? '' : ' warn')}
                          >${p.approved ? 'Approved' : 'Unapproved'}</span
                        >
                      </td>
                      <td>
                        ${p.approved
                          ? html`<span class="meta">Pinned</span>`
                          : html`<button
                              type="button"
                              class="btn small"
                              disabled=${!!action.busy}
                              onClick=${() => approve(p.file)}
                            >
                              Approve hash
                            </button>`}
                      </td>
                    </tr>`
                )}
              </tbody>
            </table>
          </div>`}
      <${ActionStatus} action=${action} />
    <//>`}`;
}
