import { and, desc, eq, isNull } from 'drizzle-orm';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import { TermiiSmsClient } from '../../clients/termii';
import type { Database } from '../../db/client';
import { otpChallenges } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { hashSecret, verifySecret } from '../../lib/crypto';
import { throwFieldError } from '../../lib/validation';

export class OtpService {
  public static readonly MAX_ATTEMPTS = 5;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
  ) {}

  public async isEnabled(): Promise<boolean> {
    const driver = this.resolver.string('otp_driver', 'log').trim().toLowerCase();

    if (driver === 'termii') {
      if (this.resolver.hasRow('otp_enabled') && !this.resolver.bool('otp_enabled', false)) {
        return false;
      }
      const apiKey = (await this.resolver.secret('termii_api_key', '')).trim();
      return apiKey !== '';
    }

    if (this.resolver.hasRow('otp_enabled')) {
      return this.resolver.bool('otp_enabled', false);
    }

    return (this.env.APP_ENV ?? 'local').toLowerCase() === 'test';
  }

  public async providerLabel(): Promise<string> {
    if (!(await this.isEnabled())) {
      return 'none';
    }
    return this.resolver.string('otp_driver', 'log').trim().toLowerCase();
  }

  public normalizeNigerianPhone(raw: string): string {
    const clean = raw.trim().replace(/[\s\-()]/g, '');

    let match = clean.match(/^0([789][01]\d{8})$/);
    if (match?.[1]) {
      return `+234${match[1]}`;
    }

    match = clean.match(/^234([789][01]\d{8})$/);
    if (match?.[1]) {
      return `+234${match[1]}`;
    }

    if (/^\+234([789][01]\d{8})$/.test(clean)) {
      return clean;
    }

    throwFieldError(
      'phone',
      'Provide a valid Nigerian mobile phone number (e.g. +2348012345678 or 08012345678).',
    );
  }

  public async issue(phone: string, purpose: string): Promise<string> {
    const normalizedPhone = this.normalizeNigerianPhone(phone);
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    const code = String((bytes[0] ?? 0) % 1_000_000).padStart(6, '0');

    const ttlMinutes = Math.max(1, this.resolver.int('otp_ttl_minutes', 10));
    const codeHash = await hashSecret(code, 50_000);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);

    await this.db.insert(otpChallenges).values({
      phone: normalizedPhone,
      purpose,
      codeHash,
      attempts: 0,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    const sms = new TermiiSmsClient(this.resolver, this.env);
    await sms.send(
      normalizedPhone,
      `Your Venance ${purpose} verification code is ${code}. Valid for ${ttlMinutes} minutes. Never share this code.`,
    );

    return code;
  }

  public async verify(phone: string, purpose: string, code: string): Promise<void> {
    const normalizedPhone = this.normalizeNigerianPhone(phone);

    const [challenge] = await this.db
      .select()
      .from(otpChallenges)
      .where(
        and(
          eq(otpChallenges.phone, normalizedPhone),
          eq(otpChallenges.purpose, purpose),
          isNull(otpChallenges.consumedAt),
        ),
      )
      .orderBy(desc(otpChallenges.id))
      .limit(1);

    if (!challenge || challenge.expiresAt.getTime() <= Date.now()) {
      throwFieldError('otp_code', 'OTP challenge is missing or expired. Request a new code.');
    }

    if (challenge.attempts >= OtpService.MAX_ATTEMPTS) {
      throwFieldError('otp_code', 'Maximum OTP verification attempts exceeded. Request a new code.');
    }

    const nextAttempts = challenge.attempts + 1;
    await this.db
      .update(otpChallenges)
      .set({ attempts: nextAttempts, updatedAt: new Date() })
      .where(eq(otpChallenges.id, challenge.id));

    const valid = await verifySecret(code.trim(), challenge.codeHash);
    if (!valid) {
      throwFieldError('otp_code', 'Invalid OTP code.');
    }

    const now = new Date();
    await this.db
      .update(otpChallenges)
      .set({ consumedAt: now, updatedAt: now })
      .where(eq(otpChallenges.id, challenge.id));
  }
}
