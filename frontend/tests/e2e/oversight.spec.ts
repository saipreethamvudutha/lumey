import { expect, test, type Page } from '@playwright/test';

/** People overseeing agents, in a real browser against a running Lumey with the demo data. */
async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByPlaceholder('you@example.com').fill(email);
  await page.getByPlaceholder('Enter your password').fill('Admin@1234');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

test('an engineer lands on their page and reaches everything about their agents', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page, 'kim@example.com');
  await expect(page).toHaveURL(/\/eng\/dashboard/);
  for (const [link, heading] of [['My agents', 'My agents'], ['While you were away', 'While you were away'], ['Board log', 'Board log'], ['Skills', 'Skills']]) {
    await page.getByRole('link', { name: link, exact: true }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('an engineer writes a skill, changes it, sees both versions and deletes it', async ({ page }) => {
  await signIn(page, 'kim@example.com');
  await page.goto('/skills');
  const name = `Test skill ${Date.now()}`;
  await page.getByPlaceholder('Careful with the database').fill(name);
  await page.getByPlaceholder(/Every schema change/).fill('First text.');
  await page.getByRole('button', { name: 'Create skill' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await page.getByPlaceholder(/Every schema change/).fill('Second text.');
  await page.getByRole('button', { name: 'Save as a new version' }).click();
  await expect(page.getByRole('button', { name: new RegExp(`${name}.*version 2`) })).toBeVisible();
  await page.getByText('Earlier versions').click();
  await expect(page.getByText('First text.')).toBeVisible();
  await page.getByRole('button', { name: 'Delete' }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
});

test('a super admin chooses the overseer; a client gets none of these pages', async ({ page, browser }) => {
  await signIn(page, 'admin@example.com');
  await page.goto('/crew');
  await page.getByRole('button', { name: /^Mochi/ }).click();
  const owner = page.getByRole('combobox', { name: 'Overseen by' });
  await owner.selectOption({ label: 'Pat L' }).catch(async () => owner.selectOption({ index: 1 }));
  await expect(owner).not.toHaveValue('');
  await expect(owner).toBeEnabled();
  await owner.selectOption('');
  await expect(owner).toHaveValue('');

  const other = await (await browser.newContext()).newPage();
  await signIn(other, 'client@example.org');
  await other.goto('/my-agents');
  await expect(other).not.toHaveURL(/my-agents/);
});

test('reloading keeps the session, and signing out ends it', async ({ page }) => {
  await signIn(page, 'kim@example.com');
  await page.reload();
  await expect(page).toHaveURL(/\/eng\/dashboard/);
  await page.getByRole('button', { name: /log ?out|sign ?out/i }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/login/);
  await page.goto('/eng/dashboard');
  await expect(page).toHaveURL(/login/);
});

test('an engineer writes to an agent on a card and sees whether it arrived; a client does not', async ({ page, browser }) => {
  await page.goto('/login');
  const words = `Hello from the browser test ${Date.now()}`;
  const Origin = new URL(page.url()).origin;
  const login = await (await page.request.post('/api/v1/auth/login', { headers: { Origin }, data: { email: 'admin@example.com', password: 'Admin@1234' } })).json();
  const headers = { Origin, Authorization: `Bearer ${login.data.accessToken}` };
  const people = (await (await page.request.get('/api/v1/users?limit=100', { headers })).json()).data as { id: string; email: string }[];
  const pat = people.find((p) => p.email === 'pat@example.com')!;
  // Nobody but a Super Admin may see agents until somebody lets them.
  const allowed = await page.request.put(`/api/v1/users/${pat.id}`, { headers, data: { canViewAgents: true } });
  expect(allowed.ok(), await allowed.text()).toBeTruthy();
  await signIn(page, 'pat@example.com'); // the login above replaced the cookie
  const projects = await (await page.request.get('/api/v1/projects', { headers })).json();
  const project = projects.data.find((p: { name: string }) => p.name === 'Fuel Analytics') ?? projects.data[0];
  // Without acceptance criteria no agent starts, so this needs no model and the page must say why.
  const made = await (await page.request.post(`/api/v1/projects/${project.id}/tasks`, { headers, data: { title: 'Browser test card', clientVisible: true } })).json();
  const card = made.data;
  expect(card?.id, JSON.stringify(made)).toBeTruthy();
  await page.goto(`/projects/${project.id}/tasks/${card.id}`);
  const box = page.locator('.ProseMirror').last();
  await box.click();
  await page.keyboard.type('@Byt');
  await page.getByRole('button', { name: /Byte/ }).or(page.getByRole('option', { name: /Byte/ })).first().click();
  await page.keyboard.type(` ${words}`);
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText(words)).toBeVisible();
  await expect(page.getByText(/Byte did not read this.*acceptance criteria/i)).toBeVisible();

  const other = await (await browser.newContext()).newPage();
  await signIn(other, 'client@example.org');
  await other.goto(`/projects/${project.id}/tasks/${card.id}`);
  await expect(other.getByText('Browser test card').first()).toBeVisible();
  await expect(other.getByText(words)).toHaveCount(0);
  await page.request.delete(`/api/v1/tasks/${card.id}`, { headers });
});
