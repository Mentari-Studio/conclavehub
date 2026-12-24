/**
 * @fileoverview Settings, Appearance.
 */
import { html, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { markSaved } from '../router.js';
import { AVATAR_STYLES, avatarUrl } from '../avatar.js';
import { styleLabel } from '../avatar-studio.js';
import { SettingList, SettingRow, SettingSection, Toggle } from '../settings-ui.js';
import { appearance, applyAppearance, saveAppearance, useReducedMotion } from '../appearance.js';

export function Appearance() {
  const [v, setV] = useState(appearance);
  const [saved, setSaved] = useState(false);
  const reduced = useReducedMotion();
  const set = (changes) => {
    const next = saveAppearance(changes);
    setV(next);
    applyAppearance(next);
    setSaved(true);
  };
  const sound = v.meetingSound;
  const pick = (label, value, options, onPick, disabled = false) =>
    html`<select
      aria-label=${label}
      data-no-dirty
      disabled=${disabled}
      value=${value}
      onChange=${(e) => onPick(e.currentTarget.value)}
    >
      ${options.map(([id, text]) => html`<option key=${id} value=${id}>${text}</option>`)}
    </select>`;
  const flag = (key, on, inverted) => ({
    checked: inverted ? localStorage.getItem(key) !== on : localStorage.getItem(key) === on,
    onChange: (next) => {
      if (next === inverted) localStorage.removeItem(key);
      else localStorage.setItem(key, on);
      markSaved();
      setSaved(true);
      setV({ ...v });
    },
  });
  return html`<${SettingSection}
    title="Appearance"
    text=${saved ? 'Saved on this device.' : 'Only on this device. Changes save by themselves.'}
  >
    <${SettingList}>
      <${SettingRow} title="Theme">
        ${pick(
          'Theme',
          v.theme,
          [
            ['light', 'Light'],
            ['dark', 'Dark'],
            ['system', 'Same as my device'],
          ],
          (theme) => set({ theme })
        )}
      <//>
      <${SettingRow} title="Text size">
        ${pick(
          'Text size',
          String(v.zoom),
          [
            ['0.9', 'Small'],
            ['1', 'Normal'],
            ['1.15', 'Large'],
          ],
          (zoom) => set({ zoom: Number(zoom) })
        )}
      <//>
      <${SettingRow} title="Messages" text="Compact fits more on the screen.">
        ${pick(
          'Messages',
          v.messageDisplay,
          [
            ['standard', 'Normal'],
            ['compact', 'Compact'],
          ],
          (messageDisplay) => set({ messageDisplay })
        )}
      <//>
      <${SettingRow} title="Clock">
        ${pick(
          'Clock',
          v.clock,
          [
            ['auto', 'Same as my language'],
            ['12', '4:00 PM'],
            ['24', '16:00'],
          ],
          (clock) => set({ clock })
        )}
      <//>
      <${SettingRow} title="Link previews" text="Show a small card under links in chat.">
        <${Toggle} label="Link previews" ...${flag('conclavehub-link-previews', '0', true)} />
      <//>
      <${SettingRow} title="Fold pictures" text="Keep pictures in chat closed until you open them.">
        <${Toggle} label="Fold pictures" ...${flag('conclavehub-images-collapsed', '1', false)} />
      <//>
      <${SettingRow} title="Avatar style for new agents">
        <img src=${avatarUrl(v.avatarStyle, 'ConclaveHub')} alt="" width="36" height="36" />
        ${pick(
          'Avatar style for new agents',
          v.avatarStyle,
          AVATAR_STYLES.map((x) => [x, styleLabel(x)]),
          (avatarStyle) => set({ avatarStyle })
        )}
      <//>
      <${SettingRow}
        title="3D avatar movement"
        text=${reduced ? 'Off, because your device asks for less motion.' : 'Lower is lighter for this device.'}
      >
        ${pick(
          '3D avatar movement',
          reduced ? 'avatar' : v.characterQuality,
          [
            ['ultra', 'Very smooth'],
            ['high', 'Smooth'],
            ['medium', 'Normal'],
            ['low', 'Light'],
            ['avatar', 'No movement'],
          ],
          (characterQuality) => set({ characterQuality }),
          reduced
        )}
      <//>
      <${SettingRow} title="Live Room sound">
        ${!sound.muted &&
        html`<input
            type="range"
            aria-label="Live Room volume"
            data-no-dirty
            min="0"
            max="1"
            step="0.05"
            value=${sound.volume}
            onInput=${(e) => set({ meetingSound: { volume: e.currentTarget.valueAsNumber } })}
          />
          ${pick(
            'Live Room voice',
            sound.voice,
            [
              ['babble', 'Babble voice'],
              ['browser', 'Real voice'],
            ],
            (voice) => set({ meetingSound: { voice } })
          )}`}
        <${Toggle}
          label="Live Room sound"
          checked=${!sound.muted}
          onChange=${(on) => set({ meetingSound: { muted: !on } })}
        />
      <//>
    <//>
  <//>`;
}
