import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AiIdleChecker } from '../src/ai-idle-checker.js';
import type { ClaudePrintOutput } from '../src/claude-print-runner.js';

vi.mock('../src/claude-print-runner.js', () => ({
  runClaudePrint: vi.fn(),
}));

import { runClaudePrint } from '../src/claude-print-runner.js';

const mockedRunClaudePrint = vi.mocked(runClaudePrint);

function mockCompletedRun(stdout: string, stderr = '') {
  const kill = vi.fn();
  mockedRunClaudePrint.mockReturnValueOnce({
    result: Promise.resolve({ stdout, stderr }),
    kill,
  });
  return { kill };
}

function mockPendingRun() {
  const kill = vi.fn();
  mockedRunClaudePrint.mockReturnValueOnce({
    result: new Promise<ClaudePrintOutput>(() => {}),
    kill,
  });
  return { kill };
}

describe('AiIdleChecker', () => {
  let checker: AiIdleChecker;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    checker = new AiIdleChecker('test-session-1234', {
      checkTimeoutMs: 5000,
      cooldownMs: 3000,
      errorCooldownMs: 1000,
      maxConsecutiveErrors: 3,
      maxContextChars: 1000,
    });
  });

  afterEach(() => {
    checker.cancel();
    vi.useRealTimers();
  });

  describe('Initialization', () => {
    it('should start in ready status', () => {
      expect(checker.status).toBe('ready');
    });

    it('should not be on cooldown initially', () => {
      expect(checker.isOnCooldown()).toBe(false);
    });

    it('should have clean initial state', () => {
      const state = checker.getState();
      expect(state.status).toBe('ready');
      expect(state.lastVerdict).toBeNull();
      expect(state.lastReasoning).toBeNull();
      expect(state.consecutiveErrors).toBe(0);
      expect(state.totalChecks).toBe(0);
      expect(state.disabledReason).toBeNull();
    });
  });

  describe('Output Parsing', () => {
    it('should parse IDLE verdict', async () => {
      mockCompletedRun('IDLE\nSession shows completion message and prompt.');

      const result = await checker.check('some terminal output');
      expect(result.verdict).toBe('IDLE');
      expect(result.reasoning).toContain('completion message');
    });

    it('should parse WORKING verdict', async () => {
      mockCompletedRun('WORKING\nSpinner characters detected, still processing.');

      const result = await checker.check('some terminal output');
      expect(result.verdict).toBe('WORKING');
      expect(result.reasoning).toContain('Spinner');
    });

    it('should handle lowercase verdict', async () => {
      mockCompletedRun('idle\nDone.');

      const result = await checker.check('output');
      expect(result.verdict).toBe('IDLE');
    });

    it('should return ERROR for unparseable output', async () => {
      mockCompletedRun('Something unexpected happened.');

      const result = await checker.check('output');
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toContain('Could not parse');
    });

    it('should return ERROR for empty output', async () => {
      mockCompletedRun('');

      const result = await checker.check('output');
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toContain('Empty output');
    });
  });

  describe('Child Process Spawn', () => {
    it('should run claude -p with configured model and prompt', async () => {
      mockCompletedRun('IDLE\nReady.');

      await checker.check('terminal output');

      expect(mockedRunClaudePrint).toHaveBeenCalledWith({
        model: checker.getConfig().model,
        prompt: expect.stringContaining('terminal output'),
      });
    });

    it('should keep Claude stderr separate from verdict output', async () => {
      mockCompletedRun('IDLE\nDone.', 'noisy warning on stderr');

      const result = await checker.check('output');
      expect(result.verdict).toBe('IDLE');
      expect(result.reasoning).toBe('Done.');
    });

    it('should include Claude stderr when no verdict is produced', async () => {
      mockCompletedRun('', 'Claude CLI failed to load settings');

      const result = await checker.check('output');
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toContain('Claude CLI failed to load settings');
    });
  });

  describe('Timeout', () => {
    it('should timeout after checkTimeoutMs and kill the child run', async () => {
      const { kill } = mockPendingRun();

      const checkPromise = checker.check('output');

      await vi.advanceTimersByTimeAsync(5100);

      const result = await checkPromise;
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toContain('timed out');
      expect(kill).toHaveBeenCalledTimes(1);
    });
  });

  describe('Cancellation', () => {
    it('should cancel an in-progress check', async () => {
      mockPendingRun();

      const checkPromise = checker.check('output');

      checker.cancel();
      expect(checker.status).toBe('ready');

      const result = await checkPromise;
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toBe('Cancelled');
    });

    it('should kill the child run on cancel', async () => {
      const { kill } = mockPendingRun();

      const checkPromise = checker.check('output');

      checker.cancel();
      await checkPromise;

      expect(kill).toHaveBeenCalledTimes(1);
    });

    it('should be a no-op if not checking', () => {
      checker.cancel();
      expect(checker.status).toBe('ready');
    });
  });

  describe('Cooldown', () => {
    it('should start cooldown after WORKING verdict', async () => {
      mockCompletedRun('WORKING\nStill processing.');

      await checker.check('output');

      expect(checker.status).toBe('cooldown');
      expect(checker.isOnCooldown()).toBe(true);
      expect(checker.getCooldownRemainingMs()).toBeGreaterThan(0);
    });

    it('should return to ready after cooldown expires', async () => {
      mockCompletedRun('WORKING\nBusy.');

      await checker.check('output');
      expect(checker.status).toBe('cooldown');

      await vi.advanceTimersByTimeAsync(3100);

      expect(checker.status).toBe('ready');
      expect(checker.isOnCooldown()).toBe(false);
    });

    it('should not start new check during cooldown', async () => {
      mockCompletedRun('WORKING\nBusy.');

      await checker.check('output');

      const result = await checker.check('output');
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toBe('On cooldown');
    });
  });

  describe('Error Handling', () => {
    it('should start error cooldown after parse error', async () => {
      mockCompletedRun('garbage output');

      await checker.check('output');

      expect(checker.status).toBe('cooldown');
      expect(checker.getState().consecutiveErrors).toBe(1);
    });

    it('should disable after maxConsecutiveErrors', async () => {
      const cooldowns = [1100, 2100];

      for (let i = 0; i < 3; i++) {
        mockCompletedRun('garbage');
        await checker.check('output');
        if (i < 2) {
          await vi.advanceTimersByTimeAsync(cooldowns[i]);
        }
      }

      expect(checker.status).toBe('disabled');
      expect(checker.getState().disabledReason).toContain('3 consecutive errors');
    });

    it('should reset error counter on successful check', async () => {
      mockCompletedRun('garbage');
      await checker.check('output');
      expect(checker.getState().consecutiveErrors).toBe(1);

      await vi.advanceTimersByTimeAsync(1100);

      mockCompletedRun('IDLE\nDone.');
      await checker.check('output');

      expect(checker.getState().consecutiveErrors).toBe(0);
    });

    it('should return ERROR if disabled', async () => {
      checker.updateConfig({ enabled: false });

      const result = await checker.check('output');
      expect(result.verdict).toBe('ERROR');
      expect(result.reasoning).toContain('Disabled');
    });
  });

  describe('Buffer Handling', () => {
    it('should strip ANSI codes from terminal buffer', async () => {
      mockCompletedRun('IDLE');

      const ansiBuffer = '\x1b[1mBold\x1b[0m \x1b[32mGreen\x1b[0m text';
      await checker.check(ansiBuffer);

      const prompt = mockedRunClaudePrint.mock.calls[0]?.[0].prompt ?? '';
      expect(prompt).toContain('Bold Green text');
      expect(prompt).not.toContain('\x1b[');
    });

    it('should trim buffer to maxContextChars', async () => {
      mockCompletedRun('IDLE');

      const longBuffer = 'x'.repeat(2000);
      await checker.check(longBuffer);

      const prompt = mockedRunClaudePrint.mock.calls[0]?.[0].prompt ?? '';
      expect(prompt).toContain('x'.repeat(1000));
      expect(prompt).not.toContain('x'.repeat(1001));
    });
  });

  describe('Config Updates', () => {
    it('should disable when config sets enabled=false', () => {
      checker.updateConfig({ enabled: false });
      expect(checker.status).toBe('disabled');
    });

    it('should re-enable when config sets enabled=true', () => {
      checker.updateConfig({ enabled: false });
      expect(checker.status).toBe('disabled');

      checker.updateConfig({ enabled: true });
      expect(checker.status).toBe('ready');
    });

    it('should update model in config', () => {
      checker.updateConfig({ model: 'claude-sonnet-4-20250514' });
      expect(checker.getConfig().model).toBe('claude-sonnet-4-20250514');
    });
  });

  describe('Reset', () => {
    it('should clear all state on reset', async () => {
      mockCompletedRun('WORKING\nBusy.');

      await checker.check('output');
      expect(checker.status).toBe('cooldown');

      checker.reset();

      expect(checker.status).toBe('ready');
      expect(checker.isOnCooldown()).toBe(false);
      const state = checker.getState();
      expect(state.lastVerdict).toBeNull();
      expect(state.consecutiveErrors).toBe(0);
    });
  });

  describe('Events', () => {
    it('should emit checkStarted event', async () => {
      const handler = vi.fn();
      checker.on('checkStarted', handler);

      mockCompletedRun('IDLE');
      await checker.check('output');

      expect(handler).toHaveBeenCalled();
    });

    it('should emit checkCompleted event with result', async () => {
      const handler = vi.fn();
      checker.on('checkCompleted', handler);

      mockCompletedRun('IDLE\nAll done.');
      await checker.check('output');

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          verdict: 'IDLE',
        })
      );
    });

    it('should emit cooldownStarted event after WORKING', async () => {
      const handler = vi.fn();
      checker.on('cooldownStarted', handler);

      mockCompletedRun('WORKING\nBusy.');
      await checker.check('output');

      expect(handler).toHaveBeenCalledWith(expect.any(Number));
    });

    it('should emit disabled event after max errors', async () => {
      const handler = vi.fn();
      checker.on('disabled', handler);

      const cooldowns = [1100, 2100];

      for (let i = 0; i < 3; i++) {
        mockCompletedRun('garbage');
        await checker.check('output');
        if (i < 2) await vi.advanceTimersByTimeAsync(cooldowns[i]);
      }

      expect(handler).toHaveBeenCalledWith(expect.stringContaining('consecutive errors'));
    });
  });

  describe('Concurrent Check Prevention', () => {
    it('should reject if already checking', async () => {
      mockPendingRun();

      const firstCheck = checker.check('output');

      const secondResult = await checker.check('output');
      expect(secondResult.verdict).toBe('ERROR');
      expect(secondResult.reasoning).toBe('Already checking');

      checker.cancel();
      await firstCheck;
    });
  });
});
