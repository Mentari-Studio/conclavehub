/**
 * @fileoverview Passes events of the task, Ralph and tool trackers on as session events.
 */
import { SessionAutoOps } from '../session-auto-ops.js';
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_autoOps'
  | '_bashToolHandlers'
  | '_bashToolParser'
  | '_contextReport'
  | '_isStopped'
  | '_isWorking'
  | '_ralphHandlers'
  | '_ralphTracker'
  | '_taskTracker'
  | '_taskTrackerHandlers'
  | '_totalInputTokens'
  | '_totalOutputTokens'
  | 'emit'
  | 'id'
  | 'writeViaMux'
>;

/** Passes tracker events on as session events. The handlers are kept so they can be removed later. */
export function forwardTrackerEvents(session: Host): void {
  session._taskTrackerHandlers = {
    taskCreated: (task) => session.emit('taskCreated', task),
    taskUpdated: (task) => session.emit('taskUpdated', task),
    taskCompleted: (task) => session.emit('taskCompleted', task),
    taskFailed: (task, error) => session.emit('taskFailed', task, error),
  };
  session._taskTracker.on('taskCreated', session._taskTrackerHandlers.taskCreated);
  session._taskTracker.on('taskUpdated', session._taskTrackerHandlers.taskUpdated);
  session._taskTracker.on('taskCompleted', session._taskTrackerHandlers.taskCompleted);
  session._taskTracker.on('taskFailed', session._taskTrackerHandlers.taskFailed);

  session._ralphHandlers = {
    loopUpdate: (state) => session.emit('ralphLoopUpdate', state),
    todoUpdate: (todos) => session.emit('ralphTodoUpdate', todos),
    completionDetected: (phrase) => session.emit('ralphCompletionDetected', phrase),
    statusBlockDetected: (block) => session.emit('ralphStatusBlockDetected', block),
    circuitBreakerUpdate: (status) => session.emit('ralphCircuitBreakerUpdate', status),
    exitGateMet: (data) => session.emit('ralphExitGateMet', data),
  };
  session._ralphTracker.on('loopUpdate', session._ralphHandlers.loopUpdate);
  session._ralphTracker.on('todoUpdate', session._ralphHandlers.todoUpdate);
  session._ralphTracker.on('completionDetected', session._ralphHandlers.completionDetected);
  session._ralphTracker.on('statusBlockDetected', session._ralphHandlers.statusBlockDetected);
  session._ralphTracker.on('circuitBreakerUpdate', session._ralphHandlers.circuitBreakerUpdate);
  session._ralphTracker.on('exitGateMet', session._ralphHandlers.exitGateMet);

  session._bashToolHandlers = {
    toolStart: (tool) => session.emit('bashToolStart', tool),
    toolEnd: (tool) => session.emit('bashToolEnd', tool),
    toolsUpdate: (tools) => session.emit('bashToolsUpdate', tools),
  };
  session._bashToolParser.on('toolStart', session._bashToolHandlers.toolStart);
  session._bashToolParser.on('toolEnd', session._bashToolHandlers.toolEnd);
  session._bashToolParser.on('toolsUpdate', session._bashToolHandlers.toolsUpdate);
}

/** Auto-compact, auto-clear and resume after a usage limit. */
export function startAutoOps(session: Host): void {
  session._autoOps = new SessionAutoOps({
    writeCommand: (cmd) => session.writeViaMux(cmd),
    isWorking: () => session._isWorking,
    isStopped: () => session._isStopped,
    getTotalTokens: () => session._totalInputTokens + session._totalOutputTokens,
    getContextReport: () => session._contextReport,
    getSessionId: () => session.id,
  });
  session._autoOps.on('autoCompact', (data) => session.emit('autoCompact', data));
  session._autoOps.on('autoClear', (data) => {
    // Reset token counts on clear
    session._totalInputTokens = 0;
    session._totalOutputTokens = 0;
    session.emit('autoClear', data);
  });
  session._autoOps.on('limitPauseScheduled', (data) => session.emit('limitPauseScheduled', data));
  session._autoOps.on('limitResume', (data) => session.emit('limitResume', data));
  session._autoOps.on('limitResumeCancelled', (data) => session.emit('limitResumeCancelled', data));
}

/**
 * Remove event listeners from TaskTracker and RalphTracker.
 * Prevents memory leaks by ensuring handlers don't persist after session stop.
 */
export function cleanupTrackerListeners(session: Host): void {
  // Remove TaskTracker handlers
  if (session._taskTrackerHandlers) {
    session._taskTracker.off('taskCreated', session._taskTrackerHandlers.taskCreated);
    session._taskTracker.off('taskUpdated', session._taskTrackerHandlers.taskUpdated);
    session._taskTracker.off('taskCompleted', session._taskTrackerHandlers.taskCompleted);
    session._taskTracker.off('taskFailed', session._taskTrackerHandlers.taskFailed);
    session._taskTrackerHandlers = null;
  }

  // Remove RalphTracker handlers
  if (session._ralphHandlers) {
    session._ralphTracker.off('loopUpdate', session._ralphHandlers.loopUpdate);
    session._ralphTracker.off('todoUpdate', session._ralphHandlers.todoUpdate);
    session._ralphTracker.off('completionDetected', session._ralphHandlers.completionDetected);
    session._ralphTracker.off('statusBlockDetected', session._ralphHandlers.statusBlockDetected);
    session._ralphTracker.off('circuitBreakerUpdate', session._ralphHandlers.circuitBreakerUpdate);
    session._ralphTracker.off('exitGateMet', session._ralphHandlers.exitGateMet);
    session._ralphHandlers = null;
  }

  // Remove BashToolParser handlers
  if (session._bashToolHandlers) {
    session._bashToolParser.off('toolStart', session._bashToolHandlers.toolStart);
    session._bashToolParser.off('toolEnd', session._bashToolHandlers.toolEnd);
    session._bashToolParser.off('toolsUpdate', session._bashToolHandlers.toolsUpdate);
    session._bashToolHandlers = null;
  }

  // Destroy all trackers to release memory and stop timers
  session._bashToolParser.destroy();
  session._taskTracker.destroy();
  session._ralphTracker.destroy();
}
