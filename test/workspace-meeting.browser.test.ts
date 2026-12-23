import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium, type Browser, type Page, type Request } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createAgent } from '../src/agents/agent-store.js';
import { appendMessage, updateMessage } from '../src/agents/chat-store.js';
import { saveSkill } from '../src/agents/skill-store.js';
import { createWorkspace, getWorkspace } from '../src/agents/workspace-store.js';
import { casePath } from '../src/config/cases-dir.js';
import { approvalInbox } from '../src/web/approval-inbox.js';
import { markSetupDone } from '../src/web/conclavehub-profile.js';
import { WebServer } from '../src/web/server.js';

let server: WebServer;
let browser: Browser;
let page: Page;
let base: string;

let agentId = '';

beforeAll(async () => {
  const agent = await createAgent({ name: 'Audit Agent', role: 'Reviewer' });
  agentId = agent.id;
  await mkdir(casePath('MeetingAudit'), { recursive: true });
  const workspace = await createWorkspace({
    id: 'meeting-audit',
    name: 'Meeting Audit WorkspaceNameWithoutAnyBreaksAtPhoneWidth',
    caseName: 'MeetingAudit',
    lead: agent.id,
    agents: [agent.id],
  });
  await appendMessage(workspace, {
    channel: 'general',
    author: { kind: 'human', id: 'admin', name: 'Audit Owner' },
    text: 'Disposable search fixture',
  });
  await markSetupDone('owner');
  server = new WebServer(0, false, true);
  await server.start();
  base = `http://127.0.0.1:${server.boundPort}`;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => localStorage.setItem('conclavehub-meeting-avatar-mode', '2d'));
  await page.goto(base + '/setup/profile');
  await page.getByLabel('Display name').fill('Audit Owner');
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await page.waitForURL('**/home');
}, 30000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
});

it('deletes a chat message and removes it from workspace search', async () => {
  await page.goto(base + '/w/meeting-audit/c/general');
  const text = page.getByText('Disposable search fixture', { exact: true });
  await text.hover();
  await page.getByRole('button', { name: 'More actions' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('menuitem', { name: 'Delete message' }).click();
  await text.waitFor({ state: 'detached' });
  const result = await page.request.get(base + '/api/workspaces/meeting-audit/search?q=Disposable+search+fixture');
  expect(result.ok()).toBe(true);
  expect(JSON.stringify((await result.json()).data)).not.toContain('Disposable search fixture');
});

it('dismisses the global More menu when the user clicks elsewhere', async () => {
  await page.goto(base + '/home');
  const more = page.getByRole('button', { name: 'More tools' });
  await more.click();
  await page.getByRole('menu', { name: 'More tools' }).waitFor();
  await page.getByRole('heading', { name: /Welcome back/ }).click();
  await page.getByRole('menu', { name: 'More tools' }).waitFor({ state: 'hidden' });
  expect(await more.getAttribute('aria-expanded')).toBe('false');
});

it('shows a focus outline for keyboard users of the chat composer', async () => {
  await page.goto(base + '/w/meeting-audit/c/general');
  const composer = page.locator('#compose-main');
  await composer.waitFor();
  await page.keyboard.press('Tab');
  await composer.focus();
  const outline = await composer.evaluate((el) => getComputedStyle(el.closest('.composer-box')!).outlineStyle);
  expect(outline).toBe('solid');
});

it('keeps Chat composer menus inside the phone viewport with formatting open', async () => {
  try {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(base + '/w/meeting-audit/c/general');
      const formatting = page.getByRole('button', { name: 'Show formatting', exact: true });
      if ((await formatting.getAttribute('aria-pressed')) !== 'true') await formatting.click();
      await page.getByRole('toolbar', { name: 'Formatting', exact: true }).waitFor();
      await page.locator('#compose-main').fill('Draft for the schedule menu');
      const [formatButton, send] = await Promise.all([
        formatting.boundingBox(),
        page.getByRole('button', { name: 'Send', exact: true }).boundingBox(),
      ]);
      expect(Math.abs(formatButton!.y - send!.y)).toBeLessThan(3);
      for (const [name, selector] of [
        ['Emoji', '.composer .emoji-pop'],
        ['Message priority', '.composer .prio-pop'],
        ['Schedule message', '.composer .later-pop'],
      ]) {
        const trigger = page.getByRole('button', { name, exact: true });
        await trigger.click();
        const popup = page.locator(selector);
        await popup.waitFor();
        const box = (await popup.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await trigger.click();
        await popup.waitFor({ state: 'hidden' });
      }
      expect(await page.locator('.chat-main').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(width);
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('places the workspace folder description below its heading and action on phones', async () => {
  await page.setViewportSize({ width: 320, height: 844 });
  try {
    await page.goto(base + '/w/meeting-audit/settings');
    const folders = page.getByRole('region', { name: 'Folders', exact: true });
    const intro = folders.getByText(/Agents of this workspace can see these/);
    const add = folders.getByRole('button', { name: 'Add folder', exact: true });
    await add.waitFor();
    expect((await intro.boundingBox())!.y).toBeGreaterThan((await add.boundingBox())!.y);
    await add.click();
    await folders.getByLabel('Folder path').waitFor();
    expect(await folders.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(320);
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('offers workspace recovery for unsupported paths and malformed links', async () => {
  for (const path of ['/not-a-view', '/c/general/extra']) {
    await page.goto(base + '/w/meeting-audit' + path);
    await page.getByRole('heading', { name: /page not found/i }).waitFor();
    expect(await page.locator('#compose-main').count()).toBe(0);
  }
  await page.evaluate(() => {
    history.pushState(null, '', '/w/meeting-audit/c/%E0%A4%A');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('heading', { name: 'Workspace page not found' }).waitFor();
  await page.getByRole('link', { name: 'Back to workspace' }).click();
  await page.locator('#compose-main').waitFor();
});

it('serves document recovery with HTTP 404 and keeps unknown API routes as JSON', async () => {
  const missing = await page.goto(base + '/not-a-conclavehub-page');
  expect(missing?.status()).toBe(404);
  expect(missing?.headers()['content-type']).toContain('text/html');
  await page.getByRole('heading', { name: 'Page not found' }).waitFor();
  await page.getByRole('link', { name: 'Go to Home' }).click();
  await page.waitForURL('**/home');
  await page.getByRole('heading', { name: /Welcome back/ }).waitFor();

  const api = await page.request.get(base + '/api/not-a-conclavehub-route', { headers: { Accept: 'text/html' } });
  expect(api.status()).toBe(404);
  expect(await api.json()).toMatchObject({ success: false });
});

it('puts workspaces before overview cards and keeps opening and creating accessible on mobile', async () => {
  await page.setViewportSize({ width: 320, height: 720 });
  try {
    await page.goto(base + '/home');
    const workspaces = page.getByRole('region', { name: 'Your workspaces' });
    const workspace = workspaces.getByRole('link', { name: /Meeting Audit/ });
    const overview = page.getByRole('region', { name: 'Workspace overview' });
    await overview.waitFor();
    expect(await page.locator('.ws-page').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(320);
    expect((await workspace.boundingBox())?.y).toBeLessThan((await overview.boundingBox())!.y);
    const create = page.getByRole('button', { name: '+ Create a new workspace', exact: true });
    await create.click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await workspace.click();
    await page.locator('#compose-main').waitFor();
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('opens Learning at the team map, then drills into an agent’s real skill and back', async () => {
  const owner = await saveSkill(
    null,
    {
      name: 'meeting-checklist',
      description: 'Review meeting readiness',
      body: 'Check the agenda and participants.',
      writer: 'human',
      autoApprove: true,
    },
    'create'
  );
  expect(owner.shared).toBe(true);
  const list = await page.request.get(base + '/api/agents');
  const agent = (await list.json()).data.find((a: { name: string }) => a.name === 'Audit Agent');
  await saveSkill(
    agent.id,
    {
      name: 'review-notes',
      description: 'Review meeting notes',
      body: 'Check decisions against the agenda.',
      writer: 'human',
      autoApprove: true,
    },
    'create'
  );

  await page.goto(base + '/learning');
  const team = page.getByRole('region', { name: 'Team knowledge' });
  await team.getByText('meeting-checklist', { exact: true }).waitFor();
  await team.getByRole('button', { name: /Audit Agent.*Reviewer/ }).click();
  await page.getByLabel('Skill or memory').selectOption('skill:review-notes');
  await page.getByRole('button', { name: 'View skill', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Learned' }).click();
  await page.getByRole('heading', { name: 'What Audit Agent learned' }).waitFor();
  await page.getByRole('tab', { name: 'Memory' }).click();
  await page.getByRole('heading', { name: "Search Audit Agent's memory" }).waitFor();
  await page.getByRole('tab', { name: 'Knowledge' }).click();
  await page.getByRole('button', { name: 'Audit Agent Change' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'All agents' }).click();
  await team.getByRole('link', { name: 'Edit About You' }).click();
  await page.getByLabel('Display name').waitFor();

  await page.goto(base + '/skills');
  const search = page.getByRole('searchbox', { name: 'Filter skills' });
  const library = page.getByRole('table', { name: 'Skill library' });
  await search.fill('review-notes');
  const row = library.getByRole('row').filter({ hasText: 'review-notes' });
  await row.getByRole('button', { name: 'Options for review-notes' }).click();
  await row.getByRole('menuitem', { name: 'Pin to the top' }).waitFor();
  await page.keyboard.press('Escape');
  await search.fill('no-matching-skill');
  await page.getByRole('status').filter({ hasText: 'No skills match your search.' }).waitFor();
});

it('shows session loading and request errors without an empty-state message', async () => {
  const failure = Promise.withResolvers<void>();
  await page.route('**/api/sessions', async (route) => {
    await failure.promise;
    await route.fulfill({ status: 503, json: { error: 'Sessions are temporarily unavailable.' } });
  });
  try {
    await page.goto(base + '/sessions', { waitUntil: 'domcontentloaded' });
    const main = page.getByRole('main');
    await main.getByRole('status').filter({ hasText: 'Loading…' }).waitFor();
    failure.resolve();
    await main.getByRole('alert').filter({ hasText: 'Sessions are temporarily unavailable.' }).waitFor();
    expect(await main.getByText('No session is running').count()).toBe(0);
  } finally {
    failure.resolve();
    await page.unroute('**/api/sessions');
  }
});

it('filters earlier conversations and distinguishes no matches from empty history', async () => {
  await page.route('**/api/history/sessions', (route) =>
    route.fulfill({
      json: {
        data: {
          sessions: [
            {
              sessionId: 'fixture-session',
              firstPrompt: 'Review the migration',
              workingDir: casePath('MeetingAudit'),
              gitBranch: 'feature/migration',
              lastModified: '2026-12-12T10:00:00.000Z',
            },
          ],
        },
      },
    })
  );
  try {
    await page.goto(base + '/sessions');
    await page.getByRole('button', { name: 'History', exact: true }).click();
    const search = page.getByRole('searchbox', { name: 'Filter session history' });
    await search.fill('FEATURE/MIGRATION');
    await page.getByText('Review the migration').waitFor();
    await search.fill('missing');
    await page.getByRole('status').filter({ hasText: 'No conversations match your search.' }).waitFor();
    expect(await page.getByText('Review the migration').count()).toBe(0);
    expect(await page.getByText('No earlier conversations').count()).toBe(0);
  } finally {
    await page.unroute('**/api/history/sessions');
  }
});

it('uses one Sessions toolbar for live terminals, layout changes, history and mobile selection', async () => {
  const ids: string[] = [];
  const name = (i: number) => 'Audit terminal ' + i;
  try {
    for (let i = 1; i <= 3; i++) {
      const created = await page.request.post(base + '/api/sessions', {
        data: { workingDir: casePath('MeetingAudit'), mode: 'shell', name: name(i) },
      });
      expect(created.ok()).toBe(true);
      const id: string = (await created.json()).data.session.id;
      ids.push(id);
      expect((await page.request.post(base + '/api/sessions/' + id + '/shell')).ok()).toBe(true);
    }
    await page.goto(base + '/sessions');
    const controls = page.getByRole('group', { name: 'Terminal controls' });
    const frames = page.locator('.pg-term-box iframe');
    const first = page.frameLocator('iframe[title="Terminal of Audit terminal 1"]');
    const nav = page.getByRole('navigation', { name: 'Sessions' });
    await nav.getByRole('button', { name: /Audit terminal 1/ }).click();
    await first.locator('body.terminal-embed').waitFor({ state: 'attached' });
    expect(await first.locator('.app > .header').isVisible()).toBe(false);
    expect(await frames.count()).toBe(1);
    const input = page.waitForResponse(
      (r) => r.url().endsWith(`/api/sessions/${ids[0]}/input`) && r.request().method() === 'POST'
    );
    await controls.getByRole('button', { name: 'Interrupt', exact: true }).click();
    const interrupted = await input;
    expect(interrupted.ok()).toBe(true);
    expect(interrupted.request().postDataJSON()).toEqual({ input: '\x03' });
    await page.getByText('Interrupt sent. Check the terminal.').waitFor();
    await controls.getByRole('button', { name: 'Split', exact: true }).click();
    expect(await frames.count()).toBe(2);
    await controls.getByRole('button', { name: 'Grid', exact: true }).click();
    expect(await frames.count()).toBe(3);
    await page.setViewportSize({ width: 390, height: 844 });
    await nav.waitFor({ state: 'hidden' });
    await page.getByLabel('Active session').selectOption(ids[1]);
    await page.getByRole('heading', { name: name(2), exact: true }).waitFor();
    await controls.getByRole('button', { name: 'Close', exact: true }).click();
    await controls.getByRole('button', { name: 'Confirm close?' }).click();
    await page.getByText('Session closed.').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.pg-term-box iframe').length === 2);
    expect(await page.locator('iframe[title="Terminal of Audit terminal 2"]').count()).toBe(0);
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('heading', { name: 'History', exact: true }).waitFor();
    expect(await frames.count()).toBe(0);
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const id of ids) await page.request.delete(base + '/api/sessions/' + id);
  }
});

it('shows an Assistant load error in place of the setup form', async () => {
  await page.route('**/api/agents', (route) =>
    route.fulfill({ status: 503, json: { error: 'The agent directory is temporarily unavailable.' } })
  );
  try {
    await page.goto(base + '/assistant');
    const main = page.getByRole('main');
    await main.getByRole('alert').filter({ hasText: 'The agent directory is temporarily unavailable.' }).waitFor();
    expect(await main.getByRole('heading', { name: 'Set up your Personal Assistant' }).count()).toBe(0);
  } finally {
    await page.unroute('**/api/agents');
  }
});

it('fills and focuses the draft from Assistant prompts and Support templates', async () => {
  const response = await page.request.get(base + '/api/agents');
  expect(response.ok()).toBe(true);
  const agents = (await response.json()).data;
  const desk = agents.find((agent: { id: string }) => agent.id === agentId);
  await page.route('**/api/agents', (route) =>
    route.fulfill({ json: { data: [{ ...desk, permissions: { ...desk.permissions, assistant: true } }] } })
  );
  await page.route('**/api/support', (route) => route.fulfill({ json: { data: { available: true, tickets: [] } } }));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + '/assistant');
    const message = page.getByRole('textbox', { name: 'Message Audit Agent' });
    await message.fill('Previous draft');
    await page.getByRole('group', { name: 'Quick prompts' }).getByRole('button', { name: "Today's brief" }).click();
    expect(await message.inputValue()).toMatch(/^Give me today's brief/);
    expect(await message.evaluate((el) => el === document.activeElement)).toBe(true);

    await page.goto(base + '/support');
    const draft = page.locator('#support-text');
    const templates = page.getByRole('group', { name: 'Quick templates' });
    await templates.getByRole('button', { name: 'Fix UI bug' }).click();
    expect(await draft.inputValue()).toBe('Fix UI/UX issue in ConclaveHub: ');
    await draft.fill('Existing support draft');
    await templates.getByRole('button', { name: 'Investigate error' }).click();
    expect(await draft.inputValue()).toBe('Existing support draft');
    expect(await draft.evaluate((el) => el === document.activeElement)).toBe(true);
  } finally {
    await page.unroute('**/api/agents');
    await page.unroute('**/api/support');
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('loads Safety Net directly and hides the multi-user Audit log in Community Edition', async () => {
  const safety = await page.goto(base + '/safety');
  expect(safety?.status()).toBe(200);
  await page.getByRole('heading', { name: 'Safety Net', exact: true }).waitFor();
  await page.goto(base + '/settings?tab=Audit+log');
  const sections = page.getByRole('navigation', { name: 'Settings sections' });
  await sections.getByRole('button', { name: 'Your profile' }).waitFor();
  expect(await sections.getByRole('button', { name: 'Audit log' }).count()).toBe(0);
});

it('explains why a fresh instance has no settings backup', async () => {
  await page.goto(base + '/settings?tab=Backups');
  await page.getByRole('button', { name: 'Back up now', exact: true }).click();
  await page.getByText('There are no settings files to back up yet.', { exact: true }).waitFor();
  expect(await page.getByRole('button', { name: /^Restore / }).count()).toBe(0);
});

it('loads the saved profile before allowing an edit', async () => {
  let reads = 0;
  await page.route('**/api/conclavehub/profile', async (route) => {
    if (route.request().method() === 'GET' && ++reads === 2) await new Promise((resolve) => setTimeout(resolve, 350));
    await route.continue();
  });
  try {
    await page.goto(base + '/settings');
    await page.getByText('Loading profile…', { exact: true }).waitFor();
    const name = page.getByLabel('Display name');
    await name.waitFor();
    expect(await name.inputValue()).toBe('Audit Owner');
    await name.fill('Edited Audit Owner');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await page.getByText('Profile saved. Agents will use these preferences.', { exact: true }).waitFor();
    await page.reload();
    await name.waitFor();
    expect(await name.inputValue()).toBe('Edited Audit Owner');
  } finally {
    await page.unroute('**/api/conclavehub/profile');
  }
});

it('shows a recovery link and no composer for an unknown channel', async () => {
  await page.goto(base + '/w/meeting-audit/c/missing-channel');
  await page.getByRole('heading', { name: 'Channel not found' }).waitFor();
  expect(await page.locator('#compose-main').count()).toBe(0);
  await page.getByRole('link', { name: 'Open #general' }).click();
  await page.locator('#compose-main').waitFor();
});

it('keeps the join token visible while the member connects to the host', async () => {
  await page.goto(base + '/computers');
  await page.getByRole('button', { name: 'Add a computer' }).click();
  await page.getByLabel('Computer name').fill('Audit member');
  await page.getByRole('button', { name: 'Create its join token' }).click();
  const pairing = page.getByRole('region', { name: 'Pairing details' });
  await pairing.getByText('Waiting for this computer to connect').waitFor();
  expect(await pairing.getByText(base + '/', { exact: true }).count()).toBe(1);
  const secret = pairing.locator('.secret');
  const token = await secret.innerText();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await pairing.getByRole('button', { name: 'Copy token' }).click();
  await pairing.getByText('Token copied.').waitFor();
  expect(await page.evaluate(async () => (await navigator.clipboard.readText()).startsWith('amm_'))).toBe(true);

  const hello = await page.request.post(base + '/api/host/m/hello', {
    headers: { Authorization: 'Bearer ' + token },
    data: { clis: ['codex'], cases: ['MeetingAudit'] },
  });
  expect(hello.ok()).toBe(true);
  await pairing.getByRole('button', { name: 'Refresh connection' }).click();
  await pairing.getByText('Connected', { exact: true }).waitFor();
  expect(await secret.count()).toBe(1);
});

it('switches agents and settings sections through compact phone controls', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await createAgent({ id: 'phone-agent', name: 'Phone Agent', role: 'Writer' });
    await page.goto(base + '/agents');
    const selector = page.getByLabel('Agent', { exact: true });
    await selector.selectOption('phone-agent');
    await page.waitForURL('**/agents/phone-agent');
    await page.getByRole('heading', { name: 'Phone Agent', exact: true }).waitFor();
    expect(await page.getByLabel('Find an agent').isVisible()).toBe(false);
    await page.getByRole('button', { name: 'New agent' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor();

    await page.goto(base + '/settings');
    const sections = page.getByLabel('Settings section', { exact: true });
    await sections.selectOption('Models');
    await page.waitForURL('**/settings?tab=Models');
    await page.getByRole('heading', { name: 'Models', exact: true }).waitFor();
    await page.getByLabel('Gateway URL').waitFor();
    expect(await page.getByRole('navigation', { name: 'Settings sections' }).isVisible()).toBe(false);

    await sections.selectOption('Appearance');
    const title = page.getByRole('heading', { name: 'Appearance', exact: true });
    const faces = page.getByRole('region', { name: 'Face style for new agents' });
    expect((await title.boundingBox())!.y).toBeLessThan((await sections.boundingBox())!.y);
    expect(await faces.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('shares page headings and card surfaces at desktop and phone widths', async () => {
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const styles = [];
      for (const [path, title, card] of [
        ['/w/meeting-audit/settings', 'Workspace settings', '.panel'],
        ['/settings?tab=License', 'License', '.pg-box'],
      ]) {
        await page.goto(base + path);
        const heading = page.getByRole('heading', { level: 1, name: title, exact: true });
        await heading.waitFor();
        expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);
        const surface = page.locator('main ' + card).first();
        const [headingBox, cardBox] = await Promise.all([heading.boundingBox(), surface.boundingBox()]);
        expect(cardBox!.x).toBeCloseTo(headingBox!.x, 0);
        expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(width);
        styles.push(
          await surface.evaluate((el) => {
            const { backgroundColor, border, borderRadius, padding } = getComputedStyle(el);
            return { backgroundColor, border, borderRadius, padding };
          })
        );
      }
      expect(styles[0]).toEqual(styles[1]);

      await page.goto(base + '/settings?tab=AI+Engines');
      const [heading, list] = await Promise.all([
        page.getByRole('heading', { level: 1, name: 'AI Engines' }).boundingBox(),
        page.locator('main .engine-list').boundingBox(),
      ]);
      expect(list!.x).toBeCloseTo(heading!.x, 0);
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('reuses the saved gateway key only at the configured address', async () => {
  const baseUrl = 'http://127.0.0.1:18577/v1';
  const endpoint = '/api/model-endpoints/conclavehub-credits';
  const saved = await page.request.post(base + '/api/model-endpoints', {
    data: {
      id: 'conclavehub-credits',
      label: 'ConclaveHub Credits',
      baseUrl,
      apiKey: 'fixture-key',
      authStyle: 'bearer',
    },
  });
  expect(saved.ok()).toBe(true);
  await page.route('**' + endpoint + '/discover-models', (route) =>
    route.fulfill({ json: { success: true, data: { models: ['fixture-model'] } } })
  );
  try {
    await page.goto(base + '/settings?tab=Models');
    const form = page.getByRole('form', { name: 'ConclaveHub Credits (Unified Gateway)' });
    const address = form.getByLabel('Gateway URL');
    const key = form.getByLabel('Gateway key');
    await address.fill(baseUrl + '/');
    expect(await key.getAttribute('required')).toBeNull();
    expect(await key.inputValue()).toBe('');
    await form.getByRole('button', { name: 'Save and find models' }).click();
    await form.getByRole('status').filter({ hasText: '1 model found' }).waitFor();

    const response = await page.request.get(base + '/api/model-endpoints');
    const { data: endpoints } = await response.json();
    expect(endpoints).toContainEqual(expect.objectContaining({ id: 'conclavehub-credits', baseUrl, apiKeySet: true }));
    const newAddress = 'http://127.0.0.1:18584/v1';
    await address.fill(newAddress);
    expect(await key.evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);
    const update = await page.request.put(base + endpoint, {
      data: { label: 'ConclaveHub Credits', baseUrl: newAddress },
    });
    expect(await update.json()).toMatchObject({ success: false, errorCode: 'INVALID_INPUT' });
  } finally {
    await page.unroute('**' + endpoint + '/discover-models');
    await page.request.delete(base + endpoint);
  }
});

it('keeps saved model addresses and aligned provider cards in Settings and setup', async () => {
  const configured = {
    'conclavehub-credits': 'http://127.0.0.1:18577/v1',
    'local-llama': 'http://127.0.0.1:18578',
  };
  for (const [id, baseUrl] of Object.entries(configured)) {
    const res = await page.request.post(base + '/api/model-endpoints', { data: { id, label: id, baseUrl } });
    expect(res.ok()).toBe(true);
  }
  try {
    const layouts = [];
    for (const path of ['/settings?tab=Models', '/setup']) {
      await page.goto(base + path);
      if (path === '/setup') {
        await page.getByRole('button', { name: 'Next', exact: true }).click();
        await page.getByRole('button', { name: 'Next', exact: true }).click();
      }
      expect(await page.getByLabel('Gateway URL').inputValue()).toBe(configured['conclavehub-credits']);
      expect(await page.getByLabel('Address', { exact: true }).inputValue()).toBe(configured['local-llama']);
      await page.getByRole('button', { name: 'Save and find models', exact: true }).first().waitFor();
      const grid = page.locator('.model-options');
      const heading = page.getByRole('heading', { name: 'Models', exact: true });
      expect(Math.abs((await heading.boundingBox())!.x - (await grid.boundingBox())!.x)).toBeLessThan(2);
      const cards = await grid.locator(':scope > .panel').evaluateAll((items) =>
        items.map((item) => {
          const { y, width, height } = item.getBoundingClientRect();
          const submit = item.querySelector(':scope > .pg-actions .btn')?.getBoundingClientRect();
          return {
            y: Math.round(y),
            width: Math.round(width),
            height: Math.round(height),
            action: submit ? Math.round(submit.top - y) : null,
          };
        })
      );
      for (const row of [cards.slice(0, 3), cards.slice(3, 6)]) {
        expect(row.map(({ action, ...box }) => box)).toEqual(
          Array(3).fill({
            y: row[0].y,
            width: row[0].width,
            height: row[0].height,
          })
        );
        expect(new Set(row.flatMap(({ action }) => (action === null ? [] : [action]))).size).toBe(1);
      }
      expect(cards[6].width).toBeGreaterThan(cards[0].width * 2);
      layouts.push(cards.map(({ width, height }) => ({ width, height })));
    }
    expect(layouts[1]).toEqual(layouts[0]);
  } finally {
    for (const id of Object.keys(configured)) await page.request.delete(base + '/api/model-endpoints/' + id);
  }
});

it('keeps the Setup footer in place while the models request is pending', async () => {
  await page.evaluate(() => localStorage.setItem('conclavehub-setup-step', '2'));
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route('**/api/model-endpoints', async (route) => {
    await pending;
    await route.continue();
  });
  try {
    await page.goto(base + '/setup');
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await page.getByRole('status').getByText('Loading…', { exact: true }).waitFor();
    const before = (await next.boundingBox())!.y;
    finish();
    await page.getByLabel('Gateway URL').waitFor();
    expect(Math.abs((await next.boundingBox())!.y - before)).toBeLessThan(2);
  } finally {
    finish();
    await page.unroute('**/api/model-endpoints');
  }
});

it('keeps Setup, Skills and Usage within a 320px viewport', async () => {
  await page.setViewportSize({ width: 320, height: 720 });
  try {
    await page.evaluate(() => localStorage.setItem('conclavehub-setup-step', '2'));
    for (const [path, ready] of [
      ['/setup', '.model-options'],
      ['/skills', '.pg-table-scroll'],
      ['/usage', '.pg-quota'],
    ]) {
      await page.goto(base + path);
      await page.locator(ready).waitFor();
      expect(await page.locator('.ws-page').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(320);
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('reviews, edits, and approves a draft from one skill card', async () => {
  const res = await page.request.get(base + '/api/agents');
  const agent = (await res.json()).data.find((a: { name: string }) => a.name === 'Audit Agent');
  const draft = await saveSkill(
    agent.id,
    {
      name: 'draft-review',
      description: 'Original description',
      body: 'Record the decisions.',
      writer: 'agent',
      autoApprove: false,
    },
    'create'
  );
  expect(draft.status).toBe('draft');
  await page.goto(base + '/skills');
  const waiting = page.getByRole('region', { name: 'Waiting for your OK' });
  const card = waiting.getByRole('listitem').filter({ hasText: 'draft-review' });
  await card.getByRole('button', { name: 'Read and edit' }).click();
  await card.getByLabel('Description', { exact: true }).fill('Updated description');
  const approve = card.getByRole('button', { name: 'Approve', exact: true });
  expect(await approve.isEnabled()).toBe(false);
  await card.getByRole('button', { name: 'Save changes', exact: true }).click();
  await card.getByText('Updated description', { exact: true }).waitFor();
  await approve.click();
  await page.getByText('draft-review is active. Agents can use it now.', { exact: true }).waitFor();
  await page.getByRole('region', { name: 'Library' }).getByText('draft-review', { exact: true }).waitFor();
});

it('shows a pending command in Activity and returns to the compact empty state after dismissal', async () => {
  const res = await page.request.post(base + '/api/sessions', {
    data: { workingDir: casePath('MeetingAudit'), mode: 'shell', name: 'Approval fixture' },
  });
  const id = (await res.json()).data.session.id;
  try {
    approvalInbox.notePrompt({
      sessionId: id,
      sessionName: 'Approval fixture',
      kind: 'permission',
      toolName: 'Bash',
      toolSummary: 'pwd',
      cwd: casePath('MeetingAudit'),
    });
    await page.goto(base + '/activity');
    const card = page.getByRole('listitem').filter({ hasText: 'Approval fixture' });
    await card.getByText('Bash: pwd', { exact: true }).waitFor();
    await card.getByRole('button', { name: 'Approve', exact: true }).waitFor();
    await card.getByRole('button', { name: 'Deny', exact: true }).waitFor();
    expect(await card.getByRole('link', { name: 'Open its terminal' }).getAttribute('href')).toBe('/session/' + id);
    await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await card.waitFor({ state: 'hidden' });
    await page.getByText('Nothing waits for your approval.', { exact: true }).waitFor();
  } finally {
    await page.request.delete(base + '/api/sessions/' + id);
  }
});

it('shows real reachable and unreachable provider readings above gateway setup', async () => {
  let healthy = true;
  const provider = createServer((_req, reply) => {
    reply.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
    reply.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const { port } = provider.address() as { port: number };
  try {
    const res = await page.request.post(base + '/api/model-endpoints', {
      data: { id: 'usage-fixture', label: 'Local usage fixture', baseUrl: `http://127.0.0.1:${port}/v1` },
    });
    expect(res.ok()).toBe(true);
    await page.goto(base + '/usage');
    const plans = page.getByRole('region', { name: 'Plan limits' });
    const gateway = page.getByRole('region', { name: 'ConclaveHub Credits (Unified Gateway)' });
    expect((await plans.boundingBox())!.y).toBeLessThan((await gateway.boundingBox())!.y);
    const row = plans.getByRole('listitem').filter({ hasText: 'Local usage fixture' });
    await page.getByRole('button', { name: 'Read again', exact: true }).click();
    await row.getByText('Running', { exact: true }).waitFor();
    healthy = false;
    await page.getByRole('button', { name: 'Read again', exact: true }).click();
    await row.getByText('Not reachable', { exact: true }).waitFor();
  } finally {
    await page.request.delete(base + '/api/model-endpoints/usage-fixture');
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
});

it('shows one self tile and preserves the agent across meeting end, workspace settings and the directory', async () => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // The app no longer starts meetings (Live Room); an old one still opens. Scheduled in the future, so
  // the real meeting routes run without starting an AI session.
  const created = await page.request.post(base + '/api/workspaces/meeting-audit/meetings', {
    data: {
      topic: 'Browser meeting regression',
      mode: 'free',
      participants: [agentId],
      channel: 'general',
      limits: { maxChars: 2000, turnTimeoutSec: 300, maxMinutes: 60, maxRounds: 3 },
      startAt: Date.parse('2099-12-03T10:00:00Z'),
    },
  });
  expect(created.ok()).toBe(true);
  const presence = page.waitForResponse((r) => r.url().endsWith('/presence') && r.request().method() === 'POST');
  await page.goto(base + `/w/meeting-audit/m/${(await created.json()).data.id}`);
  await page.getByRole('heading', { name: 'Browser meeting regression' }).waitFor();
  const gallery = page.getByRole('list', { name: 'Participants' });
  const footer = page.locator('.meet-bar');
  await gallery.getByRole('button', { name: 'Activity for Audit Agent' }).waitFor();
  await footer.getByRole('button', { name: /People/ }).click();
  await page
    .locator('#meeting-panel')
    .getByRole('heading', { name: /People/ })
    .waitFor();
  expect((await (await presence).json()).data.users).toEqual([expect.objectContaining({ id: 'user:admin' })]);
  expect(await gallery.locator('.tile.is-human').count()).toBe(1);
  await page.getByRole('button', { name: 'Close panel' }).click();
  await footer.getByRole('button', { name: 'End', exact: true }).click();
  await footer.getByRole('button', { name: 'Confirm?' }).click();
  await footer.getByRole('button', { name: 'Replay', exact: true }).waitFor();
  expect(await gallery.locator('.tile').count()).toBe(2);

  await page.goto(base + '/w/meeting-audit/settings');
  const org = page.getByRole('list', { name: 'Who reports to whom' });
  await org.getByText('Audit Agent', { exact: true }).waitFor();
  await org.getByText('Reviewer', { exact: true }).waitFor();
  await page.goto(base + '/agents');
  await page
    .getByRole('navigation', { name: 'Agents' })
    .getByRole('link', { name: /Audit Agent/ })
    .click();
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await page.locator('.pg-tab-body').getByText('Tokens', { exact: true }).waitFor();
  expect(errors).toEqual([]);
}, 45000);

it('keeps planning in Live Room, disables ended meetings and closes a thread on channel changes', async () => {
  const workspace = (await getWorkspace('meeting-audit'))!;
  const author = { kind: 'agent' as const, id: agentId, name: 'Audit Agent' };
  const root = await appendMessage(workspace, { channel: 'general', author, text: 'Planning room fixture' });
  const reply = await appendMessage(workspace, {
    channel: 'general',
    thread: root.id,
    author,
    text: 'Planning for the browser test',
  });
  const discussion = await appendMessage(workspace, {
    channel: 'agent-discussion',
    author,
    text: 'Browser test planning meeting',
  });
  const planning = {
    channel: discussion.channel,
    thread: discussion.id,
    round: 1,
    maxRounds: 2,
    participants: [agentId],
  };
  const updatePlanning = (status: 'running' | 'done') =>
    updateMessage(workspace.id, root.channel, reply.id, (message) => ({
      ...message,
      leadWorkflow: { title: 'Browser planning', stage: 'thinking', planning: { ...planning, status } },
    }));
  let phase = 'turns';
  const route = `**/channels/agent-discussion/threads/${discussion.id}/discussion`;
  const badThreadRequests: string[] = [];
  const watchRequests = (request: Request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/channels/agent-chat/messages') && url.searchParams.get('thread') === root.id) {
      badThreadRequests.push(url.pathname);
    }
  };
  page.on('request', watchRequests);
  await page.route(route, (intercept) =>
    intercept.fulfill({
      json: {
        success: true,
        data: {
          ...planning,
          phase,
          topic: discussion.text,
          startedAt: discussion.ts,
          current: agentId,
          summarizer: agentId,
          rounds: 2,
          queue: [],
        },
      },
    })
  );
  try {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
    ]) {
      phase = 'turns';
      await updatePlanning('running');
      await page.setViewportSize(viewport);
      await page.goto(`${base}/w/meeting-audit/c/general`);
      await page.locator(`#msg-${root.id} .msg-thread`).click();
      await page.locator('.lw-planning-card').getByRole('button', { name: 'Watch meeting' }).click();
      const meeting = page.locator('.chat-thread .meeting');
      await meeting.getByRole('heading', { name: discussion.text }).waitFor();
      await meeting.getByRole('button', { name: 'Activity for Audit Agent' }).waitFor();
      expect(new URL(page.url()).pathname).toBe('/w/meeting-audit/c/general');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      phase = 'ended';
      await page.locator('.chat-thread').getByText('Meeting over', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: 'Replay', exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: 'Close Live Room' }).click();
      await page.getByText(reply.text, { exact: true }).waitFor();

      await updatePlanning('done');
      await page.reload();
      await page.locator(`#msg-${root.id} .msg-thread`).click();
      const ended = page.locator('.lw-planning-card').getByRole('button', { name: 'Meeting over' });
      await ended.waitFor();
      expect(await ended.isDisabled()).toBe(true);
      await page.evaluate(() => {
        history.pushState(null, '', '/w/meeting-audit/c/agent-chat');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await page.locator('.chat-thread').waitFor({ state: 'detached' });
      await page.getByRole('heading', { name: '#agent-chat', exact: true }).waitFor();
      expect(await page.getByText('Thread not found', { exact: true }).count()).toBe(0);
    }
    expect(badThreadRequests).toEqual([]);
  } finally {
    page.off('request', watchRequests);
    await page.unroute(route);
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

it('opens the execution Live Room during review and disables Watch meeting after task completion', async () => {
  const workspace = (await getWorkspace('meeting-audit'))!;
  const author = { kind: 'agent' as const, id: agentId, name: 'Audit Agent' };
  const root = await appendMessage(workspace, { channel: 'general', author, text: 'Execution room fixture' });
  const reply = await appendMessage(workspace, {
    channel: 'general',
    thread: root.id,
    author,
    text: 'Checking execution progress',
  });
  await updateMessage(workspace.id, root.channel, reply.id, (message) => ({
    ...message,
    leadWorkflow: {
      title: 'Browser execution',
      stage: 'goal',
      tasks: [{ id: 'step-1', label: 'Review implementation', status: 'pending' }],
    },
  }));
  let state = 'review';
  const tasksRoute = '**/api/tasks';
  await page.route(tasksRoute, (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            id: 'execution-room-fixture',
            from: 'human',
            to: agentId,
            state,
            title: 'Review implementation',
            createdAt: root.ts,
            updatedAt: root.ts,
            origin: { workspace: workspace.id, channel: root.channel, thread: root.id },
          },
        ],
      },
    })
  );
  try {
    await page.goto(`${base}/w/meeting-audit/c/general`);
    const card = page.locator(`#msg-${root.id} .live-card`);
    await card.getByRole('button', { name: 'Watch meeting' }).click();
    await page.locator('.chat-thread .meeting').getByRole('heading', { name: root.text }).waitFor();

    state = 'done';
    await page.reload();
    await page.locator(`#msg-${root.id} .msg-thread`).click();
    const ended = page
      .getByRole('region', { name: 'Active goal summary' })
      .getByRole('button', { name: 'Meeting over' });
    await ended.waitFor();
    expect(await ended.isDisabled()).toBe(true);
    expect(await page.getByRole('button', { name: 'Replay', exact: true }).count()).toBe(0);
  } finally {
    await page.unroute(tasksRoute);
  }
});
