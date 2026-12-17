export const ACCOUNT_STATUSES = [
  'pending',
  'active',
  'restricted',
  'suspended',
  'closed',
] as const;

export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export function canCustomerAuthenticate(status: string): boolean {
  return status === 'pending' || status === 'active' || status === 'restricted';
}

export function canCustomerTransact(status: string): boolean {
  return status === 'active';
}

export const STAFF_ROLES = [
  'support_agent',
  'dispute_officer',
  'compliance_officer',
  'finance_operator',
  'risk_officer',
  'admin',
  'super_admin',
] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];

export const CUSTOMER_TOKENABLE_TYPE = 'App\\Models\\User';
export const STAFF_TOKENABLE_TYPE = 'App\\Domains\\IdentityAccess\\Models\\StaffUser';
