import { Role } from '@prisma/client';

export const ALL_ROLE_PERMISSIONS = [
  'dashboard.view',
  'banking.view',
  'banking.accounts.view',
  'banking.transactions.view',
  'banking.reconciliation.view',
  'banking.manage',
  'sales.view',
  'sales.manage',
  'credit.limit.create',
  'credit.limit.adjust',
  'credit.limit.approve',
  'purchases.view',
  'purchases.manage',
  'accounting.view',
  'accounting.manage',
  'inventory.view',
  'inventory.manage',
  'tax.manage',
  'reports.view',
  'reports.export',
  'reports.manage',
  'approvals.review',
  'users.view',
  'users.manage',
  'settings.manage',
] as const;

export const SYSTEM_ROLE_PERMISSIONS: Partial<Record<Role, readonly string[]>> = {
  [Role.FINANCE_MANAGER]: [
    'dashboard.view',
    'banking.view',
    'banking.manage',
    'purchases.view',
    'purchases.manage',
    'accounting.view',
    'accounting.manage',
    'reports.view',
    'reports.export',
    'reports.manage',
    'approvals.review',
  ],
  [Role.SALES_MANAGER]: [
    'dashboard.view',
    'sales.view',
    'sales.manage',
    'inventory.view',
    'reports.view',
    'reports.export',
    'approvals.review',
  ],
  [Role.INVENTORY_MANAGER]: [
    'dashboard.view',
    'purchases.view',
    'inventory.view',
    'inventory.manage',
    'reports.view',
    'approvals.review',
  ],
};

export const MANAGER_ROLES = new Set<Role>(Object.keys(SYSTEM_ROLE_PERMISSIONS) as Role[]);
