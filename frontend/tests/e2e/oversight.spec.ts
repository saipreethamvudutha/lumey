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
