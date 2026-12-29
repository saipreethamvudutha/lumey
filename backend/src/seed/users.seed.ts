import { UserRole } from '@prisma/client';
import prisma from '../config/database';
import { hashPassword } from '../utils/password';
import { getDefaultOrganizationId } from '../services/organization.service';

const SEED_USERS = [
  { name: 'Admin', email: 'admin@example.com', role: UserRole.SUPER_ADMIN, company: null },
  { name: 'Ari K', email: 'ari@example.com', role: UserRole.ADMIN, company: null },
  { name: 'Riley K', email: 'riley@example.com', role: UserRole.PRODUCT_MANAGER, company: null },
  { name: 'Kim S', email: 'kim@example.com', role: UserRole.ENGINEER, company: null },
  { name: 'Pat M', email: 'pat@example.com', role: UserRole.ENGINEER, company: null },
  { name: 'Sam R', email: 'sam@example.com', role: UserRole.ENGINEER, company: null },
  { name: 'Client PM', email: 'client@example.org', role: UserRole.CLIENT, company: 'Acme Fuel' },
  { name: 'VC Partner', email: 'investor@example.org', role: UserRole.CLIENT, company: 'Venture Fund' },
];

export async function seedUsers(): Promise<Map<string, string>> {
  console.log('Seeding users...');
  // Seed password must satisfy the production password policy
  // (10+ chars, upper + lower + digit + symbol — see auth.schema.ts).
  // Pre-launch finding #29: the previous `Admin@123` was 9 chars, which
  // meant a seed user who changed their password and tried to set it back
  // got rejected by `change-password` validation. The new value satisfies
  // every existing rule.
  const passwordHash = await hashPassword('Admin@1234');
  const organizationId = await getDefaultOrganizationId();
  const userMap = new Map<string, string>();

  for (const userData of SEED_USERS) {
    // Idempotent on password too: if a seed user already exists in the dev
    // DB and got their password changed (or pre-dates the Admin@1234 bump),
    // re-running the seed brings them back to the documented baseline so
    // the smoke spec keeps working without manual DB poking. Only the
    // seed-data flag distinguishes these users from real ones, so this is
    // safe for any environment where seed runs — production never does.
    const user = await prisma.user.upsert({
      where: { email: userData.email },
      create: { ...userData, passwordHash, isSeedData: true, organizationId },
      update: { passwordHash, isSeedData: true },
    });
    userMap.set(userData.email, user.id);
  }

  console.log(`Seeded ${SEED_USERS.length} users`);
  return userMap;
}
