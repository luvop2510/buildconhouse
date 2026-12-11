import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { kitchenFixtureCommand, prepareKitchenFixtureTransition } from './kitchen-pdf-fixtures';
import { captureRuntimeHealth } from './runtime-health';

const headers = { 'X-Floor-Id': 'second-floor' };
const stages = ['lead', 'visit', 'cad', 'design', 'quotation', 'order', 'production', 'installation', 'completed'] as const;
const istDate = (days: number) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(Date.now() + days * 86400000);

test('Numbered follow-ups from every Kitchen section appear once in the correct workspace tabs', async ({ page, context }, info) => {
  test.setTimeout(150000);
  const health = captureRuntimeHealth(page);
  const marker = randomUUID().replaceAll('-', '').slice(0, 10);
  const name = `Stage follow-ups ${marker}`;
  const phone = `9${BigInt(`0x${marker}`).toString().slice(-9).padStart(9, '0')}`;
  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });
  const response = await context.request.post('/api/kitchen-projects', { headers, data: {
    customer: { name, phone, address: 'Synthetic stage interaction acceptance' }, idempotency_key: randomUUID(),
    lead: { site_location: 'Synthetic stage interaction acceptance' },
  } });
  expect(response.ok(), await response.text()).toBe(true);
  let project = await response.json();
  const details = `/api/kitchen-projects/${project.id}`;
  const reminders = '/api/kitchen-projects/crm/reminders';
  async function get(path: string) {
    const result = await context.request.get(path, { headers });
    expect(result.ok(), await result.text()).toBe(true);
    return result.json();
  }
  const { counts: initialCounts, pending: initialPending } = await get(`${reminders}/summary`);
  const pendingBadge = (count: number) => page.getByRole('link', { name: `Follow-ups, ${count} pending`, exact: true });
  const { rows: [employee] } = await get(`${reminders}/members?project_id=${project.id}`);
  const saved: { id: string; note: string; action: string; tab: 'Today' | 'Overdue' | 'No date set' | 'Upcoming' }[] = [];

  const toggle = page.getByTestId('kitchen-followup-toggle');
  const add = page.getByTestId('kitchen-followup-add');
  const form = page.getByTestId('kitchen-followup-form');
  const due = form.getByTestId('kitchen-reminder-date');
  const save = form.getByTestId('kitchen-reminder-save');
  for (const stage of stages) {
    if (stage !== project.stage) {
      project = await prepareKitchenFixtureTransition(context.request, project, stage);
      project = await kitchenFixtureCommand(context.request, project, 'move_stage', { target_stage: stage });
    }
    expect(project.stage).toBe(stage);
    await page.goto(`/kitchen/${project.id}/stages/${stage === 'production' ? 'order' : stage}`);
    await expect(page.getByTestId('kitchen-project-ready')).toBeAttached();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('kitchen-followup-content')).toHaveCount(0);
    await toggle.click();
    const tab = stage === 'lead' ? 'Overdue' : stage === 'visit' ? 'Today' : stage === 'cad' ? 'No date set' : 'Upcoming';
    const date = { Overdue: istDate(-1), Today: istDate(0), 'No date set': '', Upcoming: istDate(90) }[tab];
    const note = `Saved ${stage} conversation`;
    const action = `Call to discuss ${stage} work`;
    await add.click();
    await expect(due).toHaveValue('');
    await due.focus();
    await expect(due).toHaveValue('');
    await expect(save).toBeDisabled();
    if (date) await due.fill(date);
    await form.getByTestId('kitchen-reminder-notes').fill(note);
    await form.getByTestId('kitchen-reminder-action').fill(action);
    await form.getByRole('button', { name: 'Assigned employee', exact: false }).click();
    await page.getByRole('menuitem', { name: employee.name, exact: true }).click();
    const submitted = page.waitForResponse(value => value.request().method() === 'PATCH'
      && new URL(value.url()).pathname === `${reminders}/${project.id}`);
    await save.click();
    const result = await submitted;
    expect(result.ok(), await result.text()).toBe(true);
    const reminder = await result.json();
    expect(reminder).toMatchObject({ stage, number: 1, notes: note, next_action: action, assigned_to: employee.id });
    expect(reminder.due_at ? Date.parse(reminder.due_at) : null).toBe(date ? Date.parse(`${date}T00:00:00+05:30`) : null);
    saved.push({ id: reminder.id, note, action, tab });
    if (stage === 'order' || stage === 'production') {
      const { rows } = await get(`${reminders}?project_id=${project.id}&tab=upcoming`);
      expect(rows).toContainEqual(expect.objectContaining({ id: reminder.id, stage, category: 'upcoming' }));
    }

    const record = page.getByTestId('kitchen-followup-record-1');
    await expect(record).toContainText(note);
    await toggle.click();
    await expect(page.getByTestId('kitchen-followup-content')).toHaveCount(0);
    await expect(pendingBadge(initialPending + saved.length)).toBeVisible();
    // Let the sidebar refresh settle before deliberately unloading the page.
    await page.waitForLoadState('networkidle');
    await page.reload();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(record).toContainText(note);
    const history = await context.request.get(`${details}/follow-ups?stage=${stage}`, { headers });
    expect(history.ok(), await history.text()).toBe(true);
    expect(history.headers()['cache-control']).toBe('no-store');
    expect((await history.json()).rows).toMatchObject([{ id: reminder.id, stage, notes: note }]);
    const width = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
    expect(width.content).toBeLessThanOrEqual(width.viewport + 1);
  }

  const legacyNote = 'Legacy customer call with a recorded discussion date only';
  const legacy = await context.request.post(`${details}/follow-ups`, { headers, data: {
    date: istDate(-5), stage: 'lead', notes: legacyNote, interaction_type: 'Call', idempotency_key: randomUUID(),
  } });
  expect(legacy.ok(), await legacy.text()).toBe(true);
  const legacyFollowup = await legacy.json();
  expect(legacyFollowup.number).toBe(2);
  const legacyId = legacyFollowup.id;
  expect((await get(details)).stage).toBe('completed');

  await page.goto('/kitchen/follow-ups');
  const search = page.getByTestId('kitchen-reminder-search');
  const team = page.getByTestId('kitchen-reminder-team');
  const row = (id: string) => page.getByTestId(`kitchen-reminder-${id}`);
  const select = (tab: string) => page.getByRole('tab', { name: new RegExp(`^${tab}\\b`) });
  await search.fill(marker);
  await search.blur();
  for (const tab of ['Today', 'Overdue', 'No date set', 'Upcoming']) {
    await select(tab).click();
    for (const reminder of saved.filter(item => item.tab === tab)) {
      await expect(row(reminder.id)).toContainText(reminder.action);
      await expect(row(reminder.id)).toContainText(reminder.note);
      await expect(row(reminder.id)).toContainText('Completed');
    }
    if (tab === 'No date set') await expect(row(legacyId)).toContainText(legacyNote);
    else await expect(row(legacyId)).toHaveCount(0);
  }
  await select('All').click();
  await team.click();
  await page.getByRole('menuitem', { name: employee.name, exact: true }).click();
  await expect(row(legacyId)).toHaveCount(0);
  const customers = page.getByRole('button', { name: `Open project details for ${name}` });
  await expect(customers).toHaveCount(saved.length);
  const lastCustomer = customers.last();
  await lastCustomer.scrollIntoViewIfNeeded();
  const scroll = page.getByTestId('kitchen-page-scroll');
  const scrollPosition = () => scroll.evaluate(element => element.scrollTop);
  const position = await scrollPosition();
  expect(position).toBeGreaterThan(0);
  await lastCustomer.click();
  const drawer = page.getByTestId('kitchen-crm-project-drawer');
  const timeline = drawer.getByTestId('kitchen-crm-timeline');
  for (const note of [legacyNote, ...saved.map(item => item.note)]) {
    await expect(timeline.getByRole('listitem').filter({ hasText: note })).toHaveCount(1);
  }
  await page.screenshot({ path: info.outputPath('kitchen-followup-history.png'), fullPage: true });
  await drawer.getByTestId('kitchen-crm-project-drawer-close').click();
  await expect(search).toHaveValue(marker);
  await expect(select('All')).toHaveAttribute('aria-selected', 'true');
  await expect(team).toHaveAccessibleName(`Filter team member: ${employee.name}`);
  await expect.poll(scrollPosition).toBeCloseTo(position, 0);

  await page.goto('/kitchen');
  await expect(pendingBadge(initialPending + saved.length + 1)).toBeVisible();
  await expect(page.getByTestId('kitchen-kpi-due-today')).toHaveAccessibleName(`Due today, ${initialCounts.today + 1}. Conversations to move forward`);
  await expect(page.getByTestId('kitchen-kpi-overdue')).toHaveAccessibleName(`Overdue, ${initialCounts.overdue + 1}. Next steps that need attention`);
  for (const reminder of saved.filter(item => item.tab === 'Today' || item.tab === 'Overdue')) {
    await expect(page.getByTestId(`kitchen-attention-${reminder.id}`)).toContainText(reminder.action);
  }
  await health.assertHealthy();
});
