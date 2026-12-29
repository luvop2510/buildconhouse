import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { mockSession } from './audit-fixtures';

test('critical customer deletion requires named review and keeps other customers', async ({ page }) => {
  await mockSession(page, '/customers', false);
  let deleted = false;
  await page.route('**/api/customers?**', route => route.fulfill({json: (deleted ? [
    {id:'keep-other',name:'Other Buyer',company:'Other Buyer',phone:'9000000001'},
  ] : [
    {id:'delete-target',name:'Synthetic Buyer',company:'Synthetic Buyer',phone:'9000000000'},
    {id:'keep-other',name:'Other Buyer',company:'Other Buyer',phone:'9000000001'},
  ])}));
  await page.route("**/api/customers/delete-target/deletion-preview?**", route => route.fulfill({json:{customer_id:"delete-target",confirmation:"a".repeat(64),counts:{customers:1},shared_records_preserved:0,private_files:0}}));
  let deletes = 0;
  await page.route(/\/api\/customers\/delete-target(?:\?.*)?$/, route => {
    expect(route.request().method()).toBe('DELETE');
    expect(new URL(route.request().url()).searchParams.get('confirmation')).toBe('a'.repeat(64));
    deletes++; deleted = true;
    return route.fulfill({json:{ok:true}});
  });
  await page.goto('/customers');
  await page.getByTestId('delete-customer-delete-target').click();
  await expect(page.getByTestId('confirm-delete-customer-list')).toBeVisible();
  await expect(page.getByTestId('confirm-delete-customer-list').getByText('Synthetic Buyer', {exact:true})).toBeVisible();
  expect(deletes).toBe(0);
  await page.getByTestId('confirm-delete-customer-list-confirm').click();
  await expect(page.getByTestId('customer-delete-target')).toHaveCount(0);
  await expect(page.getByTestId('customer-keep-other')).toBeVisible();
  expect(deletes).toBe(1);
});

test('critical Edit Customer uses the same named and signed deletion review', async ({ page }) => {
  await mockSession(page, '/customers/edit-target/edit', false, { floorId: 'ground-floor' });
  const customer = { id: 'edit-target', name: 'Synthetic edit customer', floor_id: 'ground-floor', portal_enabled: false };
  const token = 'b'.repeat(64);
  let deletes = 0;
  await page.route('**/api/customers/edit-target/deletion-preview?**', route => route.fulfill({ json: {
    customer_id: customer.id, confirmation: token, counts: { customers: 1 }, shared_records_preserved: 0, private_files: 0,
  } }));
  await page.route(/\/api\/customers\/edit-target(?:\?.*)?$/, route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: customer });
    expect(route.request().method()).toBe('DELETE');
    expect(new URL(route.request().url()).searchParams.get('confirmation')).toBe(token);
    expect(route.request().headers()['x-floor-id']).toBe('ground-floor');
    deletes++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/customers?**', route => route.fulfill({ json: deletes ? [] : [customer] }));
  await page.goto('/customers/edit-target/edit');
  await page.getByTestId('delete-customer-edit').click();
  const dialog = page.getByTestId('confirm-delete-customer-list');
  await expect(dialog).toContainText(customer.name);
  expect(deletes).toBe(0);
  await dialog.getByTestId('confirm-delete-customer-list-confirm').click();
  await expect(page).toHaveURL(/\/customers$/);
  await page.reload();
  await expect(page.getByTestId('customer-edit-target')).toHaveCount(0);
  expect(deletes).toBe(1);
});

for (const floor of ['first-floor', 'ground-floor']) test(`critical ${floor} customer reset sends one stable command and reloads the list`, async ({ page }) => {
  await mockSession(page, '/customers', false, { floorId: floor });
  let reset = false;
  let commands = 0;
  await page.route('**/api/customers?**', route => route.fulfill({json:reset ? [] : [{id:'buyer',name:'Buyer',phone:'9000000000'}]}));
  const review = {
    floor_id: floor, floor_name: floor, confirmation_phrase: `RESET ${floor}`, backup_id: randomUUID(),
    backup_verified: true, counts: { customers: 1 }, protected: { payments: 1 },
  };
  await page.route(`**/api/settings/floor-reset/${floor}/backup`, route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-floor-id']).toBe(floor);
    return route.fulfill({ json: review });
  });
  await page.route(`**/api/settings/floor-reset/${floor}`, route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-floor-id']).toBe(floor);
    expect(route.request().postDataJSON()).toEqual({ backup_id: review.backup_id, confirmation: review.confirmation_phrase });
    commands++; reset = true;
    return route.fulfill({ json: { ...review, completed_at: '2026-12-01T00:00:00Z' } });
  });
  await page.goto('/customers');
  await expect(page.getByTestId('customer-buyer')).toBeVisible();
  await expect(page.getByTestId('reset-floor-customer-data')).toHaveCount(0);
  await page.goto('/settings-floor-data');
  await page.getByTestId('floor-reset-review').click();
  await expect(page.getByText(`Backup ${review.backup_id}`)).toBeVisible();
  await page.getByTestId('floor-reset-confirmation').fill('WRONG');
  await expect(page.getByTestId('floor-reset-execute')).toBeDisabled();
  expect(commands).toBe(0);
  await page.getByTestId('floor-reset-confirmation').fill(review.confirmation_phrase);
  await page.getByTestId('floor-reset-execute').click();
  await expect(page.getByText('Floor reset complete')).toBeVisible();
  await page.goto('/customers');
  await expect(page.getByText('No customers yet')).toBeVisible();
  await expect(page.getByTestId('customer-buyer')).toHaveCount(0);
  expect(commands).toBe(1);
});

for (const floor of ['second-floor', 'third-floor']) test(`critical ${floor} does not receive the new reset action`, async ({ page }) => {
  await mockSession(page, '/customers', false, { floorId: floor });
  await page.goto('/customers');
  await expect(page.getByTestId('reset-floor-customer-data')).toHaveCount(0);
});

test('critical new Furniture ledger carries the selected canonical customer through save and reopen', async ({ page }) => {
  await mockSession(page, '/notebook/furniture-quotations', false);
  await page.addInitScript(() => localStorage.setItem('forge.active-floor',JSON.stringify('third-floor')));
  await page.route('**/api/customers?**',route=>route.fulfill({json:[{
    id: 'linked-customer', name: 'Linked showroom customer', phone: '9876543210',
    referrer_id: 'architect-1', referrer_name: 'Fixture Architect', referrer_type: 'architect',
  }]}));
  let saved: any;
  await page.route('**/api/furniture-quotations',route=>{
    if (route.request().method() === 'POST') {
      const body=route.request().postDataJSON();
      expect(body.customer_id).toBe('linked-customer');
      expect(body.referrer_id).toBe('architect-1');
      saved={...body,id:'saved-linked',floor_id:'third-floor',revision:1,created_at:'2026-10-24T00:00:00Z',updated_at:'2026-10-24T00:00:00Z',total_payable_rmb:'100.00',total_received_rmb:'0.00',balance_rmb:'100.00'};
      return route.fulfill({json:saved});
    }
    return route.fulfill({json:{rows:saved?[saved]:[],next_cursor:null}});
  });
  await page.route(/\/api\/furniture-quotations\/saved-linked(?:\?.*)?$/,route=>route.fulfill({json:saved}));
  await page.route('**/api/whatsapp/configuration',route=>route.fulfill({json:{configured:false}}));
  await page.goto('/notebook/furniture-quotations');
  await page.getByRole('button',{name:'New RNB quotation',exact:true}).click();
  await page.getByRole('button',{name:'Link customer profile',exact:true}).click();
  await page.getByRole('button',{name:'Linked showroom customer · 9876543210',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Customer name / quotation heading (RDCL)',exact:true})).toHaveValue('Linked showroom customer');
  await expect(page.getByRole('textbox',{name:'Customer WhatsApp mobile',exact:true})).toHaveValue('9876543210');
  await page.getByRole('textbox',{name:'Charge 1 RNB',exact:true}).fill('100');
  await page.getByRole('button',{name:'Remove charge 2',exact:true}).click();
  await page.getByRole('button',{name:'Save quotation',exact:true}).click();
  await expect(page.getByRole('button',{name:'Reload saved quotation',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Quotation list',exact:true}).click();
  await page.getByRole('button',{name:'Open Linked showroom customer',exact:true}).click();
  await expect(page.getByRole('button',{name:'Change linked customer',exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Customer name / quotation heading (RDCL)',exact:true})).toHaveValue('Linked showroom customer');
  await expect(page.getByRole('textbox',{name:'Customer WhatsApp mobile',exact:true})).toHaveValue('9876543210');
});

for (const allowed of [false, true]) test(`critical employee customer deletion controls follow explicit permission ${allowed}`, async ({ page }) => {
  await mockSession(page, '/customers', false, { floorId: 'first-floor', staff: {
    id: 'delete-employee', email: 'employee@example.invalid', full_name: 'Delete employee',
    role: 'sales', active: true, custom_access: false, floor_ids: ['first-floor'],
  } });
  await page.route('**/api/settings/permission-matrix/customer-deletion-access', route => route.fulfill({ json: { allowed } }));
  await page.route('**/api/customers?**', route => route.fulfill({ json: [
    { id: 'permission-buyer', name: 'Permission buyer', floor_id: 'first-floor', phone: '9000000000' },
  ] }));
  await page.goto('/customers');
  await expect(page.getByTestId('customer-permission-buyer')).toBeVisible();
  await expect(page.getByTestId('delete-customer-permission-buyer')).toHaveCount(allowed ? 1 : 0);
  await expect(page.getByTestId('reset-floor-customer-data')).toHaveCount(0);
});

test('critical customer merge previews both identities and waits for the confirmed receipt', async ({ page }) => {
  await mockSession(page, '/customers/merge-source', false, { floorId: 'ground-floor' });
  const source = { id: 'merge-source', name: 'Fixture Studio', floor_id: 'ground-floor' };
  const target = { id: 'merge-target', name: 'Fixture Studio and Gallery', floor_id: 'ground-floor', phone: '9000000051' };
  await page.route('**/api/customers/merge-source?**', route => route.fulfill({ json: source }));
  await page.route('**/api/customers/merge-target?**', route => route.fulfill({ json: target }));
  await page.route('**/api/customers?**', route => route.fulfill({ json: [source, target] }));
  const command = { duplicate_id: source.id, confirmation: 'e'.repeat(64) };
  await page.route(/\/api\/customers\/(merge-source|merge-target)\/merge-preview\?/, route => {
    const keepTarget = new URL(route.request().url()).pathname.includes(target.id);
    return route.fulfill({ json: {
      keep_id: keepTarget ? target.id : source.id,
      duplicate_id: keepTarget ? source.id : target.id,
      confirmation: command.confirmation,
      profiles: [
        { ...source, associated_floors: ['ground-floor'], records: {} },
        { ...target, associated_floors: ['ground-floor', 'first-floor'],
          records: { quotations: { count: 1, examples: [{ reference: 'TQ-FIXTURE' }] } } },
      ],
      adopted_fields: {},
    } });
  });
  const submissions: unknown[] = [];
  await page.route('**/api/customers/merge-target/merge', route => {
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { detail: 'Temporary upstream error' } });
    return route.fulfill({ json: { ok: true, retained_id: target.id, duplicate_id: source.id } });
  });
  await page.goto('/customers/merge-source');
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByTestId('open-customer-merge').click();
  const dialog = page.getByRole('dialog', { name: 'Merge duplicate customers' });
  await dialog.getByPlaceholder('Search customer by name or phone').fill('Studio');
  await dialog.getByTestId('merge-customer-option-merge-target').click();
  await dialog.getByRole('button', { name: 'Keep Fixture Studio and Gallery', exact: true }).click();
  await expect(dialog.getByText('TQ-FIXTURE')).toBeVisible();
  await expect(dialog.getByText(/Sanitary Bathroom/)).toBeVisible();
  expect(submissions).toHaveLength(0);
  await dialog.getByTestId('confirm-customer-merge').click();
  await expect(page).toHaveURL(/\/merge-source$/);
  await dialog.getByRole('button', { name: 'Retry confirmed merge', exact: true }).click();
  await expect(page).toHaveURL(/\/merge-target$/);
  expect(submissions).toEqual([command, command]);
});
