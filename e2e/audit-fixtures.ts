import type { Page } from '@playwright/test';
export const floors = [{id:'first-floor',name:'The Sanitary Bathroom',slug:'first-floor'},{id:'ground-floor',name:'Tiles',slug:'ground-floor'},{id:'second-floor',name:'Kitchen',slug:'second-floor'},{id:'third-floor',name:'Furniture',slug:'third-floor'}];
type SessionOptions = {
  floorId?: string;
  signedIn?: boolean;
  seedStorageOnce?: boolean;
  staff?: Record<string, unknown>;
  grants?: unknown[];
  floorAccess?: { all_floors: boolean; floors: typeof floors; floor_ids: string[] };
};
export async function mockSession(page: Page, path: string, failures = true, options: SessionOptions = {}) {
  const customer = path.startsWith('/home') || path.startsWith('/quotes');
  await page.addInitScript(({customer, floor, signedIn, seedStorageOnce}) => {
    if (seedStorageOnce && sessionStorage.getItem('audit.session-seeded')) return;
    if (signedIn === false) localStorage.removeItem("forge.jwt.kind");
    else localStorage.setItem('forge.jwt.kind', JSON.stringify(customer ? 'customer' : 'staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify(floor));
    if (seedStorageOnce) sessionStorage.setItem('audit.session-seeded', 'true');
  }, {customer, floor:options.floorId || (path.startsWith('/tiles')?'ground-floor':'first-floor'), signedIn: options.signedIn, seedStorageOnce: options.seedStorageOnce});
  await page.route('**/api/**', async route => {
    const p = new URL(route.request().url()).pathname;
    let body: unknown;
    if (p === '/api/health/ready') body={status:'ok'};
    else if (p === '/api/quotations/floor-reset-generation') body={generation:''};
    else if (p === '/api/auth/me') body=options.staff || {id:'audit-owner',email:'owner@example.test',full_name:'Audit Owner',role:'owner',active:true,floor_ids:floors.map(f=>f.id)};
    else if (p === '/api/auth/customer/me') body={id:'audit-customer',email:'customer@example.test',name:'Audit Customer',tier:'retail',portal_enabled:true};
    else if(p==='/api/settings/floor-access') body=options.floorAccess || {all_floors:true,floors,floor_ids:floors.map(f=>f.id)};
    else if(p==='/api/settings/access-grants/me' && options.grants !== undefined) body={grants:options.grants};
    else if(p==='/api/settings/permission-matrix') body={modules:[],roles:[],matrix:{owner:{}}};
    else if(p==='/api/settings/roles') body=[];
    // Older workflow fixtures exercise the inbox against a pre-planner API.
    else if(p==='/api/followups/planner') return route.fulfill({status:404,json:{detail:'Not Found'}});
    else if(!failures && p==='/api/customers') body=[];
    else if(p==='/api/customer-search/candidates') body=[];
    else if(!failures && p==='/api/auth/sessions') body=[];
    else if(!failures && p==='/api/notifications') body=[];
    else if(!failures && p==='/api/portal/quotations') body=[];
    else if(!failures && p==='/api/portal/quotations/page') body={items:[],total:0,has_more:false};
    else return route.fulfill({status:503,json:{detail:'Service temporarily unavailable. Please retry.'}});
    return route.fulfill({json:body});
  });
}

export function kitchenCRMReadFixture(path: string) {
  const interests = { Hot: 0, Warm: 0, Cold: 0, Final: 0, Unrated: 0 };
  const counts = { today: 0, overdue: 0, upcoming: 0, no_date: 0, completed: 0, all: 0 };
  if (path.endsWith('/crm/overview')) return { pipelines: { lead: interests, visit: interests }, recent: [] };
  if (path.endsWith('/crm/reminders/pending')) return { pending: 0 };
  if (path.endsWith('/crm/reminders/summary')) return { pending: 0, counts, attention: [], recent: [] };
  if (path.endsWith('/crm/projects')) return { rows: [], total: 0, page: 1, limit: 25, cities: [], interiors: [] };
  return undefined;
}
