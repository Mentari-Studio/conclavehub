#!/usr/bin/env node
/**
 * @fileoverview A model provider that breaks on request, to see what ConclaveHub does with a real CLI when a login, a
 * balance or a provider fails. Speaks just enough of the Anthropic API for Claude Code.
 *
 *   node scripts/dev/fake-provider.mjs [port]        (default 18998, this computer only)
 *
 * Add http://127.0.0.1:18998 as an endpoint on the Usage page (any key), and give an agent one of its models. The model's
 * name is the failure it gives:
 *   fake-login 401 · fake-balance 402 · fake-down 500 · fake-busy 529 · fake-gone 404 · fake-odd 400
 *   fake-long 413 · fake-limit 429 · fake-hang (never answers) · fake-ok (answers "ok", and sums like "What is 2 plus 3")
 *
 * While a CLI runs:
 *   curl -d 'ok' 127.0.0.1:18998/control             every model works from now on; "names" brings the failures back
 *   curl -d 'run touch note.txt' 127.0.0.1:18998/control   the next answer asks to run this command (a permission dialog)
 *
 * To see what happens when a CLI dies: scripts/dev/kill-session-cli.sh <first 8 characters of the session id>
 * Remove the endpoint again afterwards. docs/TODO/FLOW_TEST.md, part E, lists what must happen for each.
 */
import http from 'node:http';

const FAILS = {
  login: [401, 'authentication_error', 'Invalid API key provided.'],
  balance: [402, 'billing_error', 'Your credit balance is too low. Please add credits.'],
  down: [500, 'api_error', 'Internal server error'],
  busy: [529, 'overloaded_error', 'Overloaded'],
  gone: [404, 'not_found_error', 'model: fake-gone not found'],
  odd: [400, 'invalid_request_error', 'messages: unexpected value'],
  long: [413, 'request_too_large', 'prompt is too long: 300000 tokens > 200000 maximum'],
  limit: [429, 'rate_limit_error', 'You have hit your usage limit. Try again in 2 hours.'],
};
const port = Number(process.argv[2] ?? 18998);
let allWork = false;
let command;

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

function answer(res, block, delta, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: 'fake', content: [], usage };
  send('message_start', { message: { ...message, stop_reason: null } });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
  send('message_stop');
  res.end();
}

http
  .createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    if (req.url === '/control') {
      if (body.startsWith('run ')) command = body.slice(4);
      else allWork = body.trim() === 'ok';
      return json(res, 200, { allWork, command });
    }
    if (req.url.includes('/models')) {
      const names = [...Object.keys(FAILS), 'hang', 'ok'];
      return json(res, 200, { data: names.map((n) => ({ id: `fake-${n}`, object: 'model' })) });
    }
    const name = /"model"\s*:\s*"[^"]*fake-([a-z]+)/.exec(body)?.[1] ?? 'gone';
    console.log(new Date().toTimeString().slice(0, 8), req.method, req.url, name, allWork ? '(works)' : '');
    if (!allWork && name === 'hang') return;
    if (!allWork && name !== 'ok') {
      const [status, type, message] = FAILS[name] ?? FAILS.gone;
      const retry = { 'x-should-retry': String(status >= 500) };
      return json(res, status, { type: 'error', error: { type, message } }, retry);
    }
    if (command && body.includes('"name":"Bash"')) {
      const input = JSON.stringify({ command, description: 'Asked for by the fake provider' });
      command = undefined;
      const block = { type: 'tool_use', id: `toolu_${Date.now()}`, name: 'Bash', input: {} };
      return answer(res, block, { type: 'input_json_delta', partial_json: input }, 'tool_use');
    }
    const sum = [...body.matchAll(/What is (\d+) plus (\d+)/g)].pop();
    const text = sum ? String(Number(sum[1]) + Number(sum[2])) : 'ok';
    return answer(res, { type: 'text', text: '' }, { type: 'text_delta', text }, 'end_turn');
  })
  .listen(port, '127.0.0.1', () => console.log(`fake provider on http://127.0.0.1:${port}`));
