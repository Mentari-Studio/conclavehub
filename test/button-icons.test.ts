import { describe, expect, it } from 'vitest';
// @ts-expect-error plain browser module without types
import { iconFor } from '../src/web/public/conclavehub/button-icons.js';
// @ts-expect-error plain browser module without types
import { html } from '../src/web/public/conclavehub/vendor/htm-preact-standalone-3.1.1.js';

describe('button icons', () => {
  it('picks the icon from the first word', () => {
    expect(iconFor('Accept')).toBe('check');
    expect(iconFor('+ Add agents')).toBe('plus');
    expect(iconFor('Back up now')).toBe('download');
    expect(iconFor('Back to Agents')).toBe('back');
    expect(iconFor('Saving…')).toBeUndefined();
  });

  it('adds it to text buttons only', () => {
    const count = (v: { props: { children: unknown } }) => [v.props.children].flat().length;
    expect(count(html`<button class="btn small">Delete</button>`)).toBe(2);
    expect(count(html`<button class="tab">Delete</button>`)).toBe(1);
    expect(count(html`<button class="btn"><i></i></button>`)).toBe(1);
  });
});
