import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';
for (const kind of ['selection', 'quotation']) test(`critical Tile ${kind} explicitly reuses walk-ins and follow-ups across permitted floors`, async ({page}) => {
  await mockSession(page, `/tiles/${kind}`, false, {floorId:'ground-floor'});
  await page.route('**/api/quotations/customer-sources?**', route => route.fulfill({json:{items:[
    {source_kind:'walkin',source_id:'lead',floor_id:'first-floor',name:'Walk-in Person',phone:'9876543210',address:'Saved road'},
    {source_kind:'followup',source_id:'follow',floor_id:'third-floor',name:'Follow-up Person',phone:'9876543211',address:'Follow road'},
  ],has_more:false,next_skip:2}}));
  let reuse: unknown;
  let quotation: unknown;
  let customerCreates = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/customers') customerCreates++;
  });
  await page.route('**/api/quotations/customer-sources/reuse', route => {
    reuse=route.request().postDataJSON();
    return route.fulfill({json:{
      created:false,
      customer:{id:'ground-person',floor_id:'ground-floor',name:'Follow-up Person'},
      source:{phone:'9876543211',address:'Follow road',reference_source:'Design Desk'},
    }});
  });
  await page.route('**/api/customers/ground-person/quotation-profile', route => route.fulfill({ json: {
    customer: { id: 'ground-person', name: 'Follow-up Person', phone: '9876543211' }, addresses: [], default_address: null,
  } }));
  await page.route('**/api/quotations', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    quotation = route.request().postDataJSON();
    return route.fulfill({json:{id:'linked-draft',number:'TQ-1',updated_at:'first-revision'}});
  });
  await page.route('**/api/quotations/linked-draft', route => route.fulfill({json:{updated_at:'second-revision',subtotal:0,grand_total:0}}));
  await page.goto(`/tiles/${kind}`);
  const name = page.getByRole('textbox', {name:'Customer name', exact:true});
  const existingCustomer = page.getByTestId('tiles-existing-customer').filter({visible:true});
  await expect(name).toBeEditable();
  await expect(existingCustomer).toBeVisible();
  const nameBounds = await name.boundingBox();
  const buttonBounds = await existingCustomer.boundingBox();
  expect(nameBounds).not.toBeNull();
  expect(buttonBounds).not.toBeNull();
  const compact = await page.getByTestId('mobile-customer-name').isVisible();
  const aligned = Math.abs((buttonBounds!.y + buttonBounds!.height / 2) - (nameBounds!.y + nameBounds!.height / 2)) < 5;
  if (aligned && compact) expect(buttonBounds!.x).toBeGreaterThanOrEqual(nameBounds!.x + nameBounds!.width - 1);
  else if (aligned) expect(nameBounds!.x).toBeGreaterThanOrEqual(buttonBounds!.x + buttonBounds!.width - 1);
  else {
    expect(compact).toBe(true);
    expect(buttonBounds!.y).toBeGreaterThanOrEqual(nameBounds!.y + nameBounds!.height - 1);
  }
  expect(buttonBounds!.height).toBeGreaterThanOrEqual(44);
  await existingCustomer.click();
  const dialog=page.getByRole('dialog',{name:'Existing customer',exact:true});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Walk-in Person',{exact:true})).toBeVisible();
  await dialog.getByTestId('tiles-existing-followup-follow').click();
  await expect(dialog).not.toBeVisible();
  expect(reuse).toEqual({source_kind:'followup',source_id:'follow'});
  await page.getByRole('dialog', { name: 'Quotation address' }).getByRole('button', { name: 'Follow road', exact: true }).click();
  await expect(name).toHaveValue('Follow-up Person');
  const phone = page.locator('[data-testid="tiles-phone"], [data-testid="mobile-phone"]').filter({visible:true});
  await expect(phone).toHaveValue(/98765\s*43211/);
  await expect(page.locator('[data-testid="tiles-meta-ADDRESS"], [data-testid="mobile-address"]').filter({visible:true})).toHaveValue('Follow road');
  const details = page.getByRole('button', {name:'Document details',exact:true});
  if (await details.isVisible()) await details.click();
  await expect(page.getByText('Recorded reference: Design Desk', {exact:true})).toBeVisible();
  await expect.poll(() => quotation).toMatchObject({
    customer_id:'ground-person',phone_snapshot:'9876543211',address_snapshot:'Follow road',reference_source:'Design Desk',
  });
  expect(customerCreates).toBe(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
