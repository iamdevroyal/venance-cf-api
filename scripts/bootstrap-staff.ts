import { eq } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDb } from '../src/db/client';
import { staffUsers } from '../src/db/schema';
import { STAFF_ROLES, type StaffRole } from '../src/domains/identity/constants';
import {
  encryptSecretValue,
  generateBase32TotpSecret,
  hashSecret,
} from '../src/lib/crypto';

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) {
    return undefined;
  }
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function resolveDbUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }
  const envPath = resolve(process.cwd(), '../api/.env');
  if (existsSync(envPath)) {
    const content = readFileSync(envPath, 'utf8');
    const vars: Record<string, string> = {};
    for (const line of content.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eqPos = t.indexOf('=');
      if (eqPos === -1) continue;
      vars[t.slice(0, eqPos).trim()] = t.slice(eqPos + 1).trim().replace(/^["']|["']$/g, '');
    }
    if (vars.DB_CONNECTION === 'pgsql' && vars.DB_DATABASE) {
      const auth = vars.DB_PASSWORD
        ? `${encodeURIComponent(vars.DB_USERNAME || 'postgres')}:${encodeURIComponent(vars.DB_PASSWORD)}`
        : encodeURIComponent(vars.DB_USERNAME || 'postgres');
      return `postgres://${auth}@${vars.DB_HOST || '127.0.0.1'}:${vars.DB_PORT || '5432'}/${vars.DB_DATABASE}`;
    }
  }
  return 'postgres://postgres@127.0.0.1:5432/venance_api';
}

async function main(): Promise<void> {
  const email = (readArg('--email') ?? '').trim().toLowerCase();
  const name = (readArg('--name') ?? 'Venance Super Admin').trim();
  const roleArg = (readArg('--role') ?? 'super_admin').trim() as StaffRole;
  const password = readArg('--password') ?? '';
  const enableMfa = hasFlag('--enable-mfa');
  const masterKey = process.env.APP_MASTER_KEY;

  if (!email || !password || password.length < 12) {
    console.error(
      'Usage: npx tsx scripts/bootstrap-staff.ts --email admin@venance.cc --name "Super Admin" --role super_admin --password "<min-12-chars>" [--enable-mfa]',
    );
    process.exit(1);
  }

  if (!STAFF_ROLES.includes(roleArg)) {
    console.error(`Invalid role "${roleArg}". Allowed: ${STAFF_ROLES.join(', ')}`);
    process.exit(1);
  }

  const handle = createDb({ DATABASE_URL: resolveDbUrl() });
  try {
    const passwordHash = await hashSecret(password);
    const plainTotp = enableMfa ? generateBase32TotpSecret(20) : null;
    const storedTotp =
      plainTotp && masterKey ? await encryptSecretValue(plainTotp, masterKey) : plainTotp;

    const now = new Date();
    const [existing] = await handle.db
      .select()
      .from(staffUsers)
      .where(eq(staffUsers.email, email))
      .limit(1);

    if (existing) {
      await handle.db
        .update(staffUsers)
        .set({
          name,
          role: roleArg,
          password: passwordHash,
          isActive: true,
          ...(storedTotp ? { totpSecret: storedTotp, totpEnabledAt: now } : {}),
          updatedAt: now,
        })
        .where(eq(staffUsers.id, existing.id));
      console.log(`Updated staff user #${existing.id} (${email}) with role=${roleArg}`);
    } else {
      const [created] = await handle.db
        .insert(staffUsers)
        .values({
          name,
          email,
          role: roleArg,
          password: passwordHash,
          isActive: true,
          totpSecret: storedTotp,
          totpEnabledAt: enableMfa ? now : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: staffUsers.id });
      console.log(`Created staff user #${created?.id} (${email}) with role=${roleArg}`);
    }

    if (plainTotp) {
      const issuer = encodeURIComponent('Venance Admin');
      const account = encodeURIComponent(email);
      console.log(`MFA Secret: ${plainTotp}`);
      console.log(
        `OTPAuth URI: otpauth://totp/${issuer}:${account}?secret=${plainTotp}&issuer=${issuer}&digits=6&period=30`,
      );
    }
  } finally {
    await handle.close();
  }
}

void main();
