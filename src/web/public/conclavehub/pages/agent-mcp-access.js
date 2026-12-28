/**
 * @fileoverview Which MCP servers one agent may use.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { BASE, link } from '../router.js';
import { SettingList, SettingRow, Sheet, Toggle } from '../settings-ui.js';
import { enc, useFetch } from '../settings/shared.js';

/** One row for the extra tools of an agent; the list opens in a pop-up. */
export function AgentMcpAccess({ agent, onSaved }) {
  const [catalog] = useFetch('api/mcp-catalog');
  const [open, setOpen] = useState(false);
  const action = usePageAction();
  if (!catalog) return null;
  const servers = Array.isArray(catalog?.servers) ? catalog.servers : Array.isArray(catalog) ? catalog : [];
  if (!servers.length) {
    return html`<${SettingRow}
      title="Extra tools"
      text="None set up yet. Connect Notion, GitHub, or other MCP tools in Settings."
    >
      <a
        class="btn small"
        href=${BASE + 'settings?tab=MCP%20%26%20IDEs'}
        onClick=${link('/settings?tab=MCP%20%26%20IDEs')}
      >
        Set up
      </a>
    <//>`;
  }
  const picked = Array.isArray(agent?.mcpServers) ? agent.mcpServers : [];
  const on = servers.filter((s) => picked.includes(s.name));
  const flip = (name, add) =>
    action.run('Saving…', async () => {
      await actionRequest(`api/agents/${enc(agent.id)}`, {
        method: 'PATCH',
        body: { mcpServers: add ? [...picked, name] : picked.filter((x) => x !== name) },
      });
      await onSaved?.();
      return 'Saved. New sessions use it.';
    });
  return html`<${SettingRow}
      title="Extra tools"
      text=${on.length ? on.map((s) => s.name).join(', ') : `None. ${servers.length} are ready to use.`}
    >
      <button
        type="button"
        class="btn small"
        aria-label="Choose extra tools"
        onClick=${() => {
          action.clear();
          setOpen(true);
        }}
      >
        Choose
      </button>
    <//>
    ${open &&
    html`<${Sheet} title=${`Extra tools for ${agent.name}`} onClose=${() => setOpen(false)}>
      <div class="stack">
        <p class="meta">
          This agent starts without the tools you set up in your own CLIs. Turn on only what it needs. Add new ones in
          Settings → MCP & IDEs.
        </p>
        <${SettingList}>
          ${servers.map(
            (s) =>
              html`<${SettingRow} key=${s.name} title=${s.name}>
                <${Toggle}
                  label=${s.name}
                  checked=${picked.includes(s.name)}
                  disabled=${!!action.busy}
                  onChange=${(next) => flip(s.name, next)}
                />
              <//>`
          )}
        <//>
        <${ActionStatus} action=${action} />
      </div>
    <//>`}`;
}
