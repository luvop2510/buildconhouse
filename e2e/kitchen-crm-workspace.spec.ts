import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { captureRuntimeHealth } from './runtime-health';
import { kitchenPdfBytes, uploadKitchenFixturePdf } from './kitchen-pdf-fixtures';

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
  await expect(attention).toContainText(firstNote);
  await expect(attention).toContainText(`${customer} · Lead · Follow-up`);
  await expect(attention).toContainText('Overdue');
  await expect(attention.getByRole('link', { name: 'Call' })).toHaveAttribute('href', `tel:+91${phone}`);
  await expect(attention.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute('href', `https://wa.me/91${phone}`);
  await page.screenshot({ path: info.outputPath('kitchen-overview.png'), fullPage: true });
  await attention.getByRole('button', { name: `Open project details for ${customer}` }).click();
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

test('A new Kitchen lead keeps its visit, reminders, history and document through loss and restoration', async ({ page, context }, info) => {
  test.setTimeout(120000);
  const health = captureRuntimeHealth(page);
  const marker = randomUUID().replaceAll('-', '').slice(0, 10);
  const name = `Showroom fixture ${marker}`;
  const phone = `9${BigInt(`0x${marker}`).toString().slice(-9).padStart(9, '0')}`;
  const firstAction = `Call the customer about the revised island layout ${marker}`;
  const firstNote = 'Customer requested a callback in three months to discuss the revised island layout';
  const secondAction = `Call about the revised quote ${marker}`;
  const secondNote = 'Customer prefers the second showroom display';
  const visitNote = 'Checked two showroom displays';
  const lostReason = 'Customer put the renovation on hold';
  const postponeReason = 'Customer requested one more day to review the layout';
  const discussionDate = istDate(-1);
  const callbackDate = new Date(`${discussionDate}T00:00:00Z`);
  const callbackDay = callbackDate.getUTCDate();
  callbackDate.setUTCMonth(callbackDate.getUTCMonth() + 3, 1);
  const lastDay = new Date(Date.UTC(callbackDate.getUTCFullYear(), callbackDate.getUTCMonth() + 1, 0)).getUTCDate();
  callbackDate.setUTCDate(Math.min(callbackDay, lastDay));
  const callback = callbackDate.toISOString().slice(0, 10);
  const reminders = '/api/kitchen-projects/crm/reminders';
  const get = async (path: string) => {
    const response = await context.request.get(path, { headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const initial = await get('/api/kitchen-projects/crm/overview');
  const initialReminders = await get(`${reminders}/summary`);
  const pendingBadge = (count: number) => page.getByRole('link', { name: `Follow-ups, ${count} pending`, exact: true });
  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });
  await page.goto('/kitchen');
  await page.getByRole('link', { name: '0 stages to confirm', exact: true }).click();
  await expect(page).toHaveURL(/\/kitchen\/projects\?stages_to_confirm=1/);
  await expect(page.getByText('No matching projects')).toBeVisible();
  await page.goBack();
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
  const projectPath = `/api/kitchen-projects/${lead.id}`;
  const projectDetails = `/api/kitchen-projects/crm/projects/${lead.id}`;
  const link = page.getByTestId(`kitchen-project-${lead.id}`);
  const interest = page.getByTestId(`kitchen-interest-${lead.id}`);
  await page.goto(`/kitchen/stages/lead?search=${marker}`);
  await expect(link).toBeVisible();
  await interest.selectOption('Hot');
  await expect.poll(async () => (await get(projectPath)).interest_status).toBe('Hot');

  await page.goto('/kitchen');
  await expect(page.getByTestId('kitchen-crm-pipeline-lead').getByText(`Hot ${initial.pipelines.lead.Hot + 1}`, { exact: true })).toBeVisible();
  await expect(page.getByTestId('kitchen-overview-existing-visit')).toHaveCount(0);
  await expect(page.getByTestId('kitchen-overview-add-visit')).toBeVisible();
  await page.goto(`/kitchen/${lead.id}/stages/lead`);
  await page.getByTestId('kitchen-convert').click();
  await expect(page).toHaveURL(new RegExp(`/kitchen/${lead.id}/stages/visit\\b`));
  await page.getByRole('button', { name: 'Showroom visit status: Visited', exact: true }).click();
  await page.getByTestId('kitchen-visit-notes').fill(visitNote);
  await page.getByTestId('kitchen-visit-save').click();
  await expect.poll(async () => (await get(projectDetails)).showroom_visits).toBe(1);
  const { attachment } = await uploadKitchenFixturePdf(context.request, await get(projectPath), 'showroom-record.pdf');

  await page.goto('/kitchen');
  await expect(page.getByTestId('kitchen-crm-pipeline-visit').getByText(`Hot ${initial.pipelines.visit.Hot + 1}`, { exact: true })).toBeVisible();
  await page.getByTestId('kitchen-universal-search-open').click();
  await page.getByTestId('kitchen-universal-search-sheet').getByTestId('kitchen-universal-search').fill(marker);
  await page.getByTestId(`kitchen-search-project-${lead.id}`).click();
  const drawer = page.getByTestId('kitchen-crm-project-drawer');
  const timeline = drawer.getByTestId('kitchen-crm-timeline');
  const { rows: members } = await get(`${reminders}/members?project_id=${lead.id}`);
  const closeDrawer = () => drawer.getByTestId('kitchen-crm-project-drawer-close').click();
  const addFollowup = async (note: string, action: string, date: string) => {
    await drawer.getByTestId('kitchen-crm-add-follow-up').click();
    await drawer.getByTestId('kitchen-reminder-notes').fill(note);
    await drawer.getByTestId('kitchen-reminder-action').fill(action);
    await drawer.getByTestId('kitchen-reminder-date').fill(date);
    await drawer.getByLabel('Time (IST, optional)').fill('11:30');
    await drawer.getByRole('button', { name: 'Assigned employee', exact: false }).click();
    await page.getByRole('menuitem', { name: members[0].name, exact: true }).click();
    await drawer.getByTestId('kitchen-reminder-save').click();
    await expect(timeline).toContainText(note);
  };
  await expect(drawer).toContainText('1 visit recorded');
  await drawer.getByRole('link', { name: 'View full project' }).click();
  await expect(page).toHaveURL(new RegExp(`/kitchen/${lead.id}/stages/visit\\b`));
  await page.getByTestId('kitchen-followup-toggle').click();
  await page.getByTestId('kitchen-followup-add').click();
  const stageForm = page.getByTestId('kitchen-followup-form');
  await expect(stageForm.getByTestId('kitchen-reminder-date')).toHaveValue('');
  await stageForm.getByTestId('kitchen-followup-date').fill(discussionDate);
  await stageForm.getByTestId('kitchen-reminder-notes').fill(firstNote);
  await stageForm.getByTestId('kitchen-reminder-action').fill(firstAction);
  await stageForm.getByTestId('kitchen-reminder-date').fill(callback);
  await stageForm.getByLabel('Time (IST, optional)').fill('11:30');
  await stageForm.getByRole('button', { name: 'Assigned employee', exact: false }).click();
  await page.getByRole('menuitem', { name: members[0].name, exact: true }).click();
  const stageSave = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === `${reminders}/${lead.id}`);
  await stageForm.getByTestId('kitchen-reminder-save').click();
  const saved = await stageSave;
  expect(saved.ok(), await saved.text()).toBe(true);
  const followup = await saved.json();
  expect(followup).toMatchObject({ stage: 'visit', date: discussionDate, notes: firstNote,
    next_action: firstAction, assigned_to: members[0].id });
  expect(new Date(followup.due_at).toISOString()).toBe(`${callback}T06:00:00.000Z`);
  await expect(page.getByTestId('kitchen-crm-timeline').getByRole('listitem').filter({ hasText: firstNote })).toHaveCount(1);
  await expect(pendingBadge(initialReminders.pending + 1)).toBeVisible();
  await page.goto('/kitchen/follow-ups?tab=upcoming');
  const search = page.getByTestId('kitchen-reminder-search');
  await search.fill(marker);
  await search.blur();
  const first = page.getByTestId(`kitchen-reminder-${followup.id}`);
  await expect(first.getByRole('heading', { name: firstAction, exact: true })).toBeVisible();
  await expect(first).toContainText(firstNote);
  await expect(first).toContainText('Visit');
  const schedule = await page.evaluate(dueAt => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(dueAt)), followup.due_at);
  await expect(first).toContainText(schedule);
  await expect(first.getByRole('link', { name: 'Call' })).toHaveAttribute('href', `tel:+91${phone}`);
  await expect(first.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute('href', `https://wa.me/91${phone}`);
  await expect(pendingBadge(initialReminders.pending + 1)).toBeVisible();
  await page.screenshot({ path: info.outputPath('visit-callback-upcoming.png'), fullPage: true });
  await first.getByRole('button', { name: `Open project details for ${name}` }).click();
  await expect(timeline.getByRole('listitem').filter({ hasText: firstNote })).toHaveCount(1);
  await addFollowup(secondNote, secondAction, istDate());
  await closeDrawer();
  await expect(pendingBadge(initialReminders.pending + 2)).toBeVisible();

  await first.getByRole('button', { name: 'Reschedule', exact: true }).click();
  const postpone = first.getByTestId('kitchen-reminder-postpone-form');
  const postponed = new Date(`${callback}T00:00:00Z`);
  postponed.setUTCDate(postponed.getUTCDate() + 1);
  await postpone.getByTestId('kitchen-reminder-date').fill(postponed.toISOString().slice(0, 10));
  await expect(postpone.getByRole('button', { name: 'Reschedule', exact: true })).toBeDisabled();
  await postpone.getByTestId('kitchen-reminder-postpone-reason').fill(postponeReason);
  await postpone.getByRole('button', { name: 'Reschedule', exact: true }).click();
  await expect(postpone).toHaveCount(0);
  await first.getByRole('checkbox').click();
  await expect(first).toHaveCount(0);
  await page.getByRole('tab', { name: /^Completed/ }).click();
  await expect(first.getByRole('checkbox')).toBeChecked();
  await expect(pendingBadge(initialReminders.pending + 1)).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: /^Completed/ }).click();
  await search.fill(marker);
  await expect(first.getByRole('checkbox')).toBeChecked();

  await page.goto('/kitchen');
  await expect(page.getByTestId('kitchen-kpi-due-today')).toHaveAccessibleName(`Due today, ${initialReminders.counts.today + 1}. Conversations to move forward`);
  await expect(page.getByTestId('kitchen-crm-recent')).toContainText('Task completed');
  const remaining = page.getByTestId('kitchen-crm-needs-attention').locator('[data-testid^="kitchen-attention-"]').filter({ hasText: secondAction });
  await remaining.getByRole('button', { name: `Open project details for ${name}` }).click();
  await drawer.getByTestId(`kitchen-interest-${lead.id}`).selectOption('Warm');
  await expect.poll(async () => (await get(projectPath)).interest_status).toBe('Warm');
  for (const note of [visitNote, firstNote, secondNote, 'Task completed', postponeReason]) {
    await expect(timeline).toContainText(note);
  }
  const previousDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }).format(callbackDate);
  await expect(timeline.getByRole('listitem').filter({ hasText: postponeReason })).toContainText(`${previousDay}, 11:30 IST`);
  const move = async (stage: string) => {
    await drawer.getByTestId(`kitchen-crm-stage-${stage}`).click();
    await drawer.getByRole('button', { name: 'Move project', exact: true }).click();
    await expect(drawer.getByTestId(`kitchen-crm-stage-${stage}`)).toBeDisabled();
    await expect.poll(async () => (await get(projectPath)).stage).toBe(stage);
  };
  await move('cad');
  await closeDrawer();
  await page.goto(`/kitchen/stages/cad?search=${marker}`);
  await expect(link).toBeVisible();
  await page.goto('/kitchen');
  await remaining.getByRole('button', { name: `Open project details for ${name}` }).click();
  await move('visit');
  await drawer.getByRole('link', { name: 'View full project' }).click();
  await page.getByTestId('kitchen-visit-mark-lost').click();
  await page.getByTestId('kitchen-lost-reason').fill(lostReason);
  await page.getByTestId('kitchen-confirm-lost').click();
  await expect(page.getByText('Project Lost', { exact: true })).toBeVisible();
  await page.goto(`/kitchen/lost?search=${marker}`);
  await page.getByTestId(`kitchen-list-restore-${lead.id}`).click();
  await page.getByTestId('kitchen-confirm-restore').click();
  await expect(link).toHaveCount(0);
  const restored = await get(projectPath);
  expect(restored).toMatchObject({ id: lead.id, customer_id: lead.customer_id, stage: 'visit', interest_status: 'Warm' });
  expect(restored.attachments).toEqual([expect.objectContaining({ id: attachment.id, sha256: attachment.sha256, filename: attachment.filename })]);
  const { history } = await get(projectDetails);
  expect(history.map((entry: { note?: string }) => entry.note).filter(Boolean).join('\n')).toContain(lostReason);
  expect(new Set(history.map((entry: { id: string }) => entry.id)).size).toBe(history.length);
  await health.assertHealthy();
});

test('A showroom walk-in saves directly to Visit from the Kitchen dashboard', async ({ page, context }, info) => {
  test.setTimeout(80000);
  const marker = randomUUID().replaceAll('-', '').slice(0, 10);
  const customer = `Walk-in fixture ${marker}`;
  const phone = `9${BigInt(`0x${marker}`).toString().slice(-9).padStart(9, '0')}`;
  const overview = async () => (await context.request.get('/api/kitchen-projects/crm/overview', { headers })).json();
  const initial = await overview();
  const initialReminders = await (await context.request.get('/api/kitchen-projects/crm/reminders/summary', { headers })).json();
  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });
  await page.goto('/kitchen');
  await page.getByTestId('kitchen-overview-add-visit').click();
  const intake = page.getByTestId('kitchen-create-visit-sheet');
  await expect(intake.getByTestId('kitchen-create-lead-date')).toHaveCount(0);
  await expect(intake.getByTestId('kitchen-intake-visit-date')).toBeVisible();
  await expect(intake.getByTestId('kitchen-existing-customer')).toHaveCount(0);
  await intake.getByTestId('kitchen-customer-name').fill(customer);
  await intake.getByTestId('kitchen-customer-phone').fill(phone);
  await intake.getByTestId('kitchen-customer-address').fill('Synthetic walk-in site address');
  await intake.getByTestId('kitchen-customer-city').fill('Fixture City');
  await intake.getByTestId('kitchen-create-lead-site').fill('North showroom site');
  await intake.getByTestId('kitchen-create-lead-source').fill('Showroom');
  await intake.getByTestId('kitchen-create-lead-budget').fill('260000');
  await intake.getByTestId('kitchen-create-lead-notes').fill('Discussed delivery and finishes');
  await intake.getByTestId('kitchen-intake-visit-notes').fill('Viewed the GI display');
  await intake.getByRole('button', { name: 'Interest status: Warm', exact: true }).click();
  await intake.getByRole('button', { name: 'Display / model interested in: GI', exact: true }).click();
  await expect(intake).toBeVisible();
  await page.screenshot({ path: info.outputPath('kitchen-walk-in-form.png') });
  const write = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/kitchen-projects');
  await intake.getByRole('button', { name: 'Save visit', exact: true }).click();
  const response = await write;
  expect(response.ok(), await response.text()).toBe(true);
  const saved = await response.json();
  expect(saved.stage).toBe('visit');
  expect(saved.visit).toMatchObject({ visit_date: istDate(), status: 'Visited', display_model: 'GI' });
  const row = page.getByTestId(`kitchen-project-${saved.id}`);
  await expect(intake).toBeHidden();
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();
  const project = await (await context.request.get(`/api/kitchen-projects/crm/projects/${saved.id}`, { headers })).json();
  expect(project.showroom_visits).toBe(1);
  expect(project.details).toMatchObject({
    city: 'Fixture City', project_site: 'North showroom site', budget: '260000.00',
    source: 'Showroom', enquiry_notes: 'Discussed delivery and finishes',
  });
  const interest = page.getByTestId(`kitchen-interest-${saved.id}`);
  await interest.selectOption('Hot');
  await expect(interest).toHaveValue('Hot');
  const membersResponse = await context.request.get(`/api/kitchen-projects/crm/reminders/members?project_id=${saved.id}`, { headers });
  expect(membersResponse.ok()).toBe(true);
  const { rows: members } = await membersResponse.json();
  const preview = page.getByTestId(`kitchen-project-overview-${saved.id}`);
  if (await preview.isVisible()) {
    await preview.click();
  } else {
    await page.goto('/kitchen');
    await page.getByTestId('kitchen-universal-search-open').click();
    await page.getByTestId('kitchen-universal-search').fill(marker);
    await page.getByTestId(`kitchen-search-project-${saved.id}`).click();
  }
  const drawer = page.getByTestId('kitchen-crm-project-drawer');
  await expect(drawer.getByText(customer, { exact: true })).toBeVisible();
  await drawer.getByTestId('kitchen-crm-add-follow-up').click();
  const action = `Confirm measurements ${marker}`;
  await drawer.getByTestId('kitchen-reminder-notes').fill('Customer requested a morning site visit.');
  await drawer.getByTestId('kitchen-reminder-action').fill(action);
  await drawer.getByTestId('kitchen-reminder-date').fill(istDate());
  await drawer.getByRole('button', { name: 'Assigned employee', exact: false }).click();
  await page.getByRole('menuitem', { name: members[0].name, exact: true }).click();
  await drawer.getByTestId('kitchen-reminder-save').click();
  await expect(drawer.getByTestId('kitchen-crm-timeline')).toContainText('Customer requested a morning site visit.');
  await drawer.getByRole('link', { name: 'View full project' }).click();
  await expect(page.getByTestId('kitchen-project-ready')).toBeAttached();
  await page.getByTestId('kitchen-project-actions').click();
  await page.getByRole('menuitem', { name: 'Documents', exact: true }).click();
  const filename = `walk-in-${marker}.pdf`;
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('kitchen-document-pick').click();
  await (await chooser).setFiles({ name: filename, mimeType: 'application/pdf', buffer: kitchenPdfBytes(filename) });
  await page.getByTestId('kitchen-document-upload').click();
  await expect(page.getByTestId('kitchen-file-progress')).toContainText(`${filename} uploaded`);
  await page.screenshot({ path: info.outputPath('kitchen-walk-in-pdf-saved.png') });
  const persisted = await (await context.request.get(`/api/kitchen-projects/${saved.id}`, { headers })).json();
  expect(persisted.attachments.some((file: { filename: string }) => file.filename === filename)).toBe(true);
  await page.goto('/kitchen');
  await expect(page.getByTestId('kitchen-crm-pipeline-visit')
    .getByText(`Hot ${initial.pipelines.visit.Hot + 1}`, { exact: true })).toBeVisible();
  await expect(page.getByTestId('kitchen-crm-recent')
    .getByRole('button', { name: new RegExp(`${customer}.*Follow-up recorded`) })).toBeVisible();
  await expect(page.getByTestId('kitchen-kpi-due-today')).toHaveAccessibleName(
    `Due today, ${initialReminders.counts.today + 1}. Conversations to move forward`);
  expect((await overview()).pipelines.lead).toEqual(initial.pipelines.lead);
});
