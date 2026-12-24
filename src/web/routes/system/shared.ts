/**
 * @fileoverview Helpers that more than one group of system routes uses.
 */
import { isMultiUserMode } from '../../../config/multiuser.js';
import {
  type AuthPort,
  type ConfigPort,
  type EventPort,
  type InfraPort,
  type KeepWarmPort,
  type SessionPort,
  type TabLayoutPort,
} from '../../ports/index.js';

/** What the system routes need from the server. */
export type SystemRouteContext = SessionPort &
  EventPort &
  ConfigPort &
  InfraPort &
  AuthPort &
  TabLayoutPort &
  KeepWarmPort;

/**
 * True when a login protects the server: CONCLAVEHUB_PASSWORD is set, or multi-user mode is
 * on (every person has their own credential). The tunnel guard and the `loginConfigured`
 * field of GET /api/tunnel/status both read this, so the page's answer mirrors the guard.
 */
export function isLoginConfigured(): boolean {
  return !!process.env.CONCLAVEHUB_PASSWORD || isMultiUserMode();
}
