import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { captureRuntimeHealth } from './runtime-health';

const headers = { 'X-Floor-Id': 'second-floor' };
const istDate = (days = 0) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(Date.now() + days * 86400000);

test('Kitchen overview and follow-ups share saved records and exact project history', async ({ page, context }, info) => {
  test.setTimeout(75000);
  const health = captureRuntimeHealth(page);
  const marker = randomUUID().replaceAll('-', '').slice(0, 10);
  const customer = `Kitchen workspace ${marker}`;
  const phone = `9${BigInt(`0x${marker}`).toString().slice(-9).padStart(9, '0')}`;
  const firstNote = `Discussed showroom options and budget ${marker}`;
  const firstAction = `Call about the showroom visit ${marker}`;
  const nextNote = `Customer wants to discuss with family ${marker}`;
  const nextAction = `Follow up when the family decides ${marker}`;
  const created = await context.request.post('/api/kitchen-projects', { headers, data: {
    idempotency_key: randomUUID(),
    customer: { name: customer, phone, address: 'Synthetic site address', city: 'Fixture City' },
    lead: { lead_date: istDate(), notes: 'Original lead note' },
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const project = await created.json();
  const base = '/api/kitchen-projects/crm/reminders';
  const people = await context.request.get(`${base}/members?project_id=${project.id}`, { headers });
  expect(people.ok(), await people.text()).toBe(true);
  const { rows: members } = await people.json();
  expect(members.length).toBeGreaterThan(0);
  const seeded = await context.request.patch(`${base}/${project.id}`, { headers, data: {
    notes: firstNote, next_action: firstAction, due_date: istDate(-1), due_time: '11:00',
    assigned_to: members[0].id, idempotency_key: randomUUID(),
  } });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const original = await seeded.json();

  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });
  await page.goto('/kitchen');
  const attention = page.getByTestId(`kitchen-attention-${original.id}`);
  await expect(attention).toContainText(firstAction);
  await expect(attention).toContainText('Overdue');
  await page.screenshot({ path: info.outputPath('kitchen-overview.png'), fullPage: true });
  await attention.click();
  const drawer = page.getByTestId('kitchen-crm-project-drawer');
  await expect(drawer).toContainText(customer);
  await expect(drawer).toContainText(firstNote);
  await expect(drawer).toContainText('0 visits recorded');
  await expect(drawer).toContainText('More details');
  await page.screenshot({ path: info.outputPath('kitchen-project-drawer.png'), fullPage: true });
  await drawer.getByTestId('kitchen-crm-add-follow-up').click();
  await drawer.getByTestId('kitchen-reminder-notes').fill(nextNote);
  await drawer.getByTestId('kitchen-reminder-action').fill(nextAction);
  await drawer.getByRole('button', { name: 'Assigned employee', exact: false }).click();
  await page.getByRole('menuitem', { name: members[0].name, exact: true }).click();
  await drawer.getByTestId('kitchen-reminder-save').click();
  const timeline = drawer.getByTestId('kitchen-crm-timeline');
  await expect(timeline).toContainText(nextNote);
  await expect(timeline).toContainText(firstNote);
  await expect(timeline).toContainText('Original lead note');
  await timeline.screenshot({ path: info.outputPath('kitchen-conversation-history.png') });
  await drawer.getByTestId('kitchen-crm-project-drawer-close').click();

  await page.getByTestId('kitchen-kpi-overdue').click();
  await expect(page).toHaveURL(/\/kitchen\/follow-ups\?tab=overdue/);
  const search = page.getByTestId('kitchen-reminder-search');
  await search.fill(marker);
  const row = page.getByTestId(`kitchen-reminder-${original.id}`);
  await expect(row).toContainText(firstNote);
  await expect(row.getByRole('link', { name: 'Call' })).toHaveAttribute('href', `tel:+91${phone}`);
  await expect(row.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute('href', `https://wa.me/91${phone}`);
  await page.screenshot({ path: info.outputPath('kitchen-follow-ups.png'), fullPage: true });
  await row.getByRole('button', { name: `Open project details for ${customer}` }).click();
  await expect(drawer).toContainText(nextNote);
  await drawer.getByTestId('kitchen-crm-project-drawer-close').click();
  await expect(search).toHaveValue(marker);
  await row.getByRole('checkbox').click();
  await expect(row).toHaveCount(0);
  await page.getByRole('tab', { name: /^Completed/ }).click();
  await expect(row.getByRole('checkbox')).toBeChecked();
  await page.getByRole('tab', { name: /^No date set/ }).click();
  await expect(page.getByTestId('kitchen-reminder-list')).toContainText(nextAction);
  await health.assertHealthy();
});

test('Overview opens the working lead and showroom forms and records a single visit', async ({ page, context }) => {
  const marker = randomUUID().replaceAll('-', '').slice(0, 10);
  const name = `Showroom fixture ${marker}`;
  const phone = `9${BigInt(`0x${marker}`).toString().slice(-9).padStart(9, '0')}`;
  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });
  await page.goto('/kitchen');
  await page.getByTestId('kitchen-overview-add-lead').click();
  await page.getByTestId('kitchen-customer-name').fill(name);
  await page.getByTestId('kitchen-customer-phone').fill(phone);
  await page.getByTestId('kitchen-customer-address').fill('Synthetic showroom fixture address');
  const leadWrite = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/kitchen-projects');
  await page.getByTestId('kitchen-create-submit').click();
  const leadResponse = await leadWrite;
  expect(leadResponse.ok(), await leadResponse.text()).toBe(true);
  const lead = await leadResponse.json();

  await page.goto('/kitchen');
  await page.getByTestId('kitchen-overview-add-visit').click();
  const picker = page.getByTestId('kitchen-add-visit');
  await picker.getByRole('button', { name: 'Open leads', exact: true }).click();
  await picker.getByTestId('kitchen-universal-search').fill(marker);
  await picker.getByTestId(`kitchen-search-project-${lead.id}`).click();
  await picker.getByRole('button', { name: 'Open visit form' }).click();
  await expect(page).toHaveURL(new RegExp(`/kitchen/${lead.id}/stages/visit\\b`));
  await page.getByRole('button', { name: 'Showroom visit status: Visited', exact: true }).click();
  await page.getByTestId('kitchen-visit-notes').fill('Checked two showroom displays');
  await page.getByTestId('kitchen-visit-save').click();
  await expect.poll(async () => {
    const response = await context.request.get(`/api/kitchen-projects/crm/projects/${lead.id}`, { headers });
    const data = await response.json();
    return data.showroom_visits;
  }).toBe(1);
});
