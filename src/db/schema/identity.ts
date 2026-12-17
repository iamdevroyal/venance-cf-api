import {
  bigint,
  bigserial,
  boolean,
  date,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    phone: varchar('phone', { length: 24 }).notNull().unique(),
    recoveryEmail: varchar('recovery_email', { length: 255 }).unique(),
    pinHash: varchar('pin_hash', { length: 255 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('pending'),
    kycTier: smallint('kyc_tier').notNull().default(0),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: false, mode: 'date' }),
    recoveryCooldownUntil: timestamp('recovery_cooldown_until', { withTimezone: false, mode: 'date' }),
    rememberToken: varchar('remember_token', { length: 100 }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('users_status_index').on(table.status)],
);

export const staffUsers = pgTable(
  'staff_users',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    password: varchar('password', { length: 255 }).notNull(),
    role: varchar('role', { length: 32 }).notNull(),
    totpSecret: text('totp_secret'),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: false, mode: 'date' }),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('staff_users_role_index').on(table.role),
    index('staff_users_is_active_index').on(table.isActive),
  ],
);

export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    phone: varchar('phone', { length: 24 }).notNull(),
    purpose: varchar('purpose', { length: 32 }).notNull(),
    codeHash: varchar('code_hash', { length: 255 }).notNull(),
    attempts: smallint('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: false, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('otp_challenges_phone_index').on(table.phone),
    index('otp_challenges_purpose_index').on(table.purpose),
  ],
);

export const passwordResetTokens = pgTable('password_reset_tokens', {
  email: varchar('email', { length: 255 }).primaryKey(),
  token: varchar('token', { length: 255 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
});

export const sessions = pgTable(
  'sessions',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' }),
    ipAddress: varchar('ip_address', { length: 45 }),
    userAgent: text('user_agent'),
    payload: text('payload').notNull(),
    lastActivity: integer('last_activity').notNull(),
  },
  (table) => [
    index('sessions_user_id_index').on(table.userId),
    index('sessions_last_activity_index').on(table.lastActivity),
  ],
);

export const personalAccessTokens = pgTable(
  'personal_access_tokens',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tokenableType: varchar('tokenable_type', { length: 255 }).notNull(),
    tokenableId: bigint('tokenable_id', { mode: 'number' }).notNull(),
    name: text('name').notNull(),
    token: varchar('token', { length: 64 }).notNull().unique(),
    abilities: text('abilities'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: false, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('personal_access_tokens_tokenable_type_tokenable_id_index').on(
      table.tokenableType,
      table.tokenableId,
    ),
    index('personal_access_tokens_expires_at_index').on(table.expiresAt),
  ],
);

export const userProfiles = pgTable('user_profiles', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: bigint('user_id', { mode: 'number' })
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  firstName: varchar('first_name', { length: 80 }).notNull(),
  middleName: varchar('middle_name', { length: 80 }),
  lastName: varchar('last_name', { length: 80 }).notNull(),
  dateOfBirth: date('date_of_birth', { mode: 'string' }),
  countryCode: varchar('country_code', { length: 2 }).notNull().default('NG'),
  bvnHash: varchar('bvn_hash', { length: 255 }),
  ninHash: varchar('nin_hash', { length: 255 }),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const policyConsents = pgTable(
  'policy_consents',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    policyType: varchar('policy_type', { length: 48 }).notNull(),
    policyVersion: varchar('policy_version', { length: 32 }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: false, mode: 'date' }).notNull(),
    ipAddress: varchar('ip_address', { length: 45 }),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('policy_consents_user_id_policy_type_index').on(table.userId, table.policyType)],
);

export const kycCases = pgTable(
  'kyc_cases',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetTier: smallint('target_tier').notNull(),
    status: varchar('status', { length: 24 }).notNull().default('pending'),
    verificationProvider: varchar('verification_provider', { length: 64 }),
    providerReference: varchar('provider_reference', { length: 128 }),
    submittedPayloadEncrypted: text('submitted_payload_encrypted'),
    reviewedByStaffId: bigint('reviewed_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
      { onDelete: 'set null' },
    ),
    reviewNotes: text('review_notes'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('kyc_cases_status_index').on(table.status),
    index('kyc_cases_user_id_status_index').on(table.userId, table.status),
  ],
);
