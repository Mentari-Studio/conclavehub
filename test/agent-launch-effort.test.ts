import { describe, expect, it } from 'vitest';
import { agentEffortPayload, agentLaunchPayload } from '../src/web/routes/agent-routes.js';

describe('agentEffortPayload & agentLaunchPayload', () => {
  it('passes top-level effort for Claude Code and normalizes ultra -> ultracode', () => {
    expect(agentEffortPayload('claude', 'high')).toEqual({ effort: 'high' });
    expect(agentEffortPayload('claude', 'ultra')).toEqual({ effort: 'ultracode' });
    expect(agentLaunchPayload('claude', 'claude-sonnet-4-6', 'max')).toEqual({
      model: 'claude-sonnet-4-6',
      effort: 'max',
    });
    // Unsupported Claude effort values (e.g. off/minimal) are not forwarded.
    expect(agentEffortPayload('claude', 'off')).toEqual({});
  });

  it('merges reasoningEffort into codexConfig without clobbering dangerouslyBypassApprovals', () => {
    expect(agentEffortPayload('codex', 'medium')).toEqual({
      codexConfig: { reasoningEffort: 'medium' },
    });
    expect(agentLaunchPayload('codex', 'gpt-5.4', 'high')).toEqual({
      codexConfig: {
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        dangerouslyBypassApprovals: true,
      },
    });
  });

  it('passes thinking into piConfig for Pi', () => {
    expect(agentEffortPayload('pi', 'xhigh')).toEqual({
      piConfig: { thinking: 'xhigh' },
    });
    expect(agentLaunchPayload('pi', 'sonnet', 'high')).toEqual({
      piConfig: {
        model: 'sonnet',
        thinking: 'high',
      },
    });
  });

  it('resolves base model + effort into Antigravity effort-suffixed model IDs', () => {
    expect(agentLaunchPayload('antigravity', 'gemini-4-neon', 'high')).toEqual({
      antigravityConfig: {
        model: 'gemini-4-neon-high',
        dangerouslySkipPermissions: true,
      },
    });
    expect(agentLaunchPayload('antigravity', 'gemini-4-neon-low', 'xhigh')).toEqual({
      antigravityConfig: {
        model: 'gemini-4-neon-xhigh',
        dangerouslySkipPermissions: true,
      },
    });
    expect(agentEffortPayload('antigravity', 'high')).toEqual({});
    expect(agentEffortPayload('unknown-cli', 'high')).toEqual({});
  });
});
