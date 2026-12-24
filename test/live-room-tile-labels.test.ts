import { describe, expect, it } from 'vitest';
// @ts-expect-error browser module without types
import { compactCount, modelLabel, toolLabel } from '../src/web/public/conclavehub/live-room/tile-activity.js';

describe('meeting tile labels', () => {
  it('names tool calls in words', () => {
    expect(toolLabel({ name: 'mcp__conclavehub__meeting_say' }).label).toBe('Speaking');
    expect(toolLabel({ name: 'Bash' })).toEqual({ label: 'Terminal', icon: 'term' });
    expect(toolLabel({ name: 'Bash', step: 'Testing' }).label).toBe('Testing');
    expect(toolLabel({ name: 'Read' }).label).toBe('Reading');
    expect(toolLabel({ name: 'mcp__x__open_tab' }).label).toBe('Open tab');
  });
  it('shortens counts and model ids', () => {
    expect([compactCount(950), compactCount(153400), compactCount(1234567), compactCount(25_000_000)]).toEqual([
      '950',
      '153K',
      '1.2M',
      '25M',
    ]);
    expect(modelLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelLabel('claude-haiku-5-5-20261001')).toBe('Haiku 5.5');
    expect(modelLabel('gpt-5.1-codex')).toBe('gpt-5.1-codex');
  });
});
