/**
 * @fileoverview Headless Chromium CDP browser routes used by agent MCP `browser_*` tools.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  browserClick,
  browserEval,
  browserNavigate,
  browserScreenshot,
  browserSnapshot,
  browserType,
  closeBrowserSession,
} from '../../agents/browser-runner.js';
import { webFetchMarkdown, webSearch } from '../../agents/web-research.js';
import { agentErrorReply, agentGate } from './agent-routes.js';

function browserKey(req: FastifyRequest): string {
  const sid = req.headers['x-conclavehub-parent-session'];
  if (typeof sid === 'string' && sid.trim()) return `sess:${sid.trim().slice(0, 80)}`;
  return 'default';
}

export function registerBrowserRoutes(app: FastifyInstance): void {
  app.post('/api/browser/navigate', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({ url: z.string().url().max(2000), allowLoopback: z.boolean().optional() })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await browserNavigate(browserKey(req), b.url, { allowLoopback: b.allowLoopback }) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/browser/snapshot', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      return { success: true, data: await browserSnapshot(browserKey(req)) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/browser/click', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({ selector: z.string().min(1).max(500) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await browserClick(browserKey(req), b.selector) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/browser/type', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({
          selector: z.string().min(1).max(500),
          text: z.string().max(4000),
          submit: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await browserType(browserKey(req), b.selector, b.text, b.submit) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/browser/screenshot', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({
          url: z.string().url().max(2000).optional(),
          selector: z.string().min(1).max(500).optional(),
          fullPage: z.boolean().optional(),
          allowLoopback: z.boolean().optional(),
          clip: z
            .object({
              x: z.number().min(0),
              y: z.number().min(0),
              width: z.number().positive().max(4096),
              height: z.number().positive().max(4096),
            })
            .optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await browserScreenshot(browserKey(req), b) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/browser/eval', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({ expression: z.string().min(1).max(2000) })
        .strict()
        .parse(req.body ?? {});
      return { success: true, data: await browserEval(browserKey(req), b.expression) };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.delete('/api/browser/session', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    return { success: true, data: { closed: await closeBrowserSession(browserKey(req)) } };
  });

  app.post('/api/research/search', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({
          query: z.string().trim().min(1).max(400),
          maxResults: z.number().int().min(1).max(10).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return {
        success: true,
        data: await webSearch(b.query, { maxResults: b.maxResults, sessionKey: browserKey(req) }),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });

  app.post('/api/research/fetch', async (req, reply) => {
    if (!agentGate(req, reply)) return;
    try {
      const b = z
        .object({
          url: z.string().url().max(2000),
          maxChars: z.number().int().min(200).max(40_000).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      return {
        success: true,
        data: await webFetchMarkdown(b.url, { maxChars: b.maxChars }),
      };
    } catch (err) {
      return agentErrorReply(reply, err);
    }
  });
}
