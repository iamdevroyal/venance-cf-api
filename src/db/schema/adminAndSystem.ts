import {
  bigint,
  bigserial,
  index,
  integer,
  json,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { staffUsers } from './identity';

export const adminAuditLogs = pgTable(
  'admin_audit_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorType: varchar('actor_type', { length: 64 }).notNull(),
    actorId: bigint('actor_id', { mode: 'number' }),
    action: varchar('action', { length: 100 }).notNull(),
    targetType: varchar('target_type', { length: 64 }),
    targetId: varchar('target_id', { length: 64 }),
    reason: varchar('reason', { length: 255 }),
    beforeState: json('before_state').$type<Record<string, unknown> | null>(),
    afterState: json('after_state').$type<Record<string, unknown> | null>(),
    ipAddress: varchar('ip_address', { length: 45 }),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }).notNull(),
  },
  (table) => [
    index('admin_audit_logs_action_index').on(table.action),
    index('admin_audit_logs_created_at_index').on(table.createdAt),
  ],
);

export const systemSettings = pgTable('system_settings', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  key: varchar('key', { length: 100 }).notNull().unique(),
  value: text('value'),
  valueType: varchar('value_type', { length: 16 }).notNull().default('string'),
  description: varchar('description', { length: 255 }),
  updatedByStaffId: bigint('updated_by_staff_id', { mode: 'number' }).references(
    () => staffUsers.id,
    { onDelete: 'set null' },
  ),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    notifiableType: varchar('notifiable_type', { length: 255 }).notNull(),
    notifiableId: bigint('notifiable_id', { mode: 'number' }).notNull(),
    type: varchar('type', { length: 255 }).notNull(),
    data: text('data').notNull(),
    readAt: timestamp('read_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('notifications_notifiable_type_notifiable_id_index').on(
      table.notifiableType,
      table.notifiableId,
    ),
  ],
);

export const cache = pgTable(
  'cache',
  {
    key: varchar('key', { length: 255 }).primaryKey(),
    value: text('value').notNull(),
    expiration: integer('expiration').notNull(),
  },
  (table) => [index('cache_expiration_index').on(table.expiration)],
);

export const cacheLocks = pgTable(
  'cache_locks',
  {
    key: varchar('key', { length: 255 }).primaryKey(),
    owner: varchar('owner', { length: 255 }).notNull(),
    expiration: integer('expiration').notNull(),
  },
  (table) => [index('cache_locks_expiration_index').on(table.expiration)],
);

export const jobs = pgTable(
  'jobs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    queue: varchar('queue', { length: 255 }).notNull(),
    payload: text('payload').notNull(),
    attempts: smallint('attempts').notNull(),
    reservedAt: integer('reserved_at'),
    availableAt: integer('available_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('jobs_queue_index').on(table.queue)],
);

export const jobBatches = pgTable('job_batches', {
  id: varchar('id', { length: 255 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  totalJobs: integer('total_jobs').notNull(),
  pendingJobs: integer('pending_jobs').notNull(),
  failedJobs: integer('failed_jobs').notNull(),
  failedJobIds: text('failed_job_ids').notNull(),
  options: text('options'),
  cancelledAt: integer('cancelled_at'),
  createdAt: integer('created_at').notNull(),
  finishedAt: integer('finished_at'),
});

export const failedJobs = pgTable('failed_jobs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  uuid: varchar('uuid', { length: 255 }).notNull().unique(),
  connection: text('connection').notNull(),
  queue: text('queue').notNull(),
  payload: text('payload').notNull(),
  exception: text('exception').notNull(),
  failedAt: timestamp('failed_at', { withTimezone: false, mode: 'date' }).notNull().defaultNow(),
});
