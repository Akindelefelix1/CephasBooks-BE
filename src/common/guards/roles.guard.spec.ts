import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { jest } from '@jest/globals';
import { RolesGuard } from './roles.guard.ts';

describe('RolesGuard custom permissions', () => {
  const context = (
    permissions: string[],
    method = 'POST',
    url = '/api/v1/sales/quotations',
    role = Role.ACCOUNTANT,
  ) =>
    ({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          url,
          user: { role, customRoleId: 'role-a', permissions },
        }),
      }),
    }) as unknown as ExecutionContext;

  it('allows a custom role when its base role and granular permission both allow access', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue([Role.ACCOUNTANT]) };
    expect(
      new RolesGuard(reflector as unknown as Reflector).canActivate(context(['sales.manage'])),
    ).toBe(true);
  });

  it('denies a custom role when the granular permission is missing', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue([Role.ACCOUNTANT]) };
    expect(
      new RolesGuard(reflector as unknown as Reflector).canActivate(context(['sales.view'])),
    ).toBe(false);
  });

  it('enforces custom permissions without a system-role decorator', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    const guard = new RolesGuard(reflector as unknown as Reflector);
    expect(guard.canActivate(context(['sales.view'], 'GET'))).toBe(true);
    expect(guard.canActivate(context([], 'GET'))).toBe(false);
  });

  it('allows staff to read onboarding completion state after login', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context([], 'GET', '/api/v1/organizations/current/onboarding'),
      ),
    ).toBe(true);
  });

  it('allows sales staff to read the product catalogue required by POS', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['sales.view'], 'GET', '/api/v1/operations/products?status=active'),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        context(['sales.view'], 'GET', '/api/v1/operations/warehouses?status=active'),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(context(['sales.view'], 'POST', '/api/v1/operations/products')),
    ).toBe(false);
  });

  it('allows sales staff to read configured tax rates but requires tax management to change them', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['sales.view'], 'GET', '/api/v1/operations/tax-rates?asOf=2026-01-01', Role.MEMBER),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        context(['inventory.manage'], 'PATCH', '/api/v1/operations/tax-rates/rate-id', Role.MEMBER),
      ),
    ).toBe(false);
    expect(
      guard.canActivate(
        context(['tax.manage'], 'PATCH', '/api/v1/operations/tax-rates/rate-id', Role.MEMBER),
      ),
    ).toBe(true);
  });

  it('lets a custom manage permission override its base role on mapped modules', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['sales.manage'], 'POST', '/api/v1/sales/quotations', Role.MEMBER),
      ),
    ).toBe(true);
  });

  it('allows inventory managers to create categories and products', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(
          ['inventory.view', 'inventory.manage'],
          'POST',
          '/api/v1/operations/product-categories',
          Role.MEMBER,
        ),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        context(
          ['inventory.view', 'inventory.manage'],
          'POST',
          '/api/v1/operations/products',
          Role.MEMBER,
        ),
      ),
    ).toBe(true);
  });

  it('keeps inventory view-only access read-only', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['inventory.view'], 'POST', '/api/v1/operations/products', Role.MEMBER),
      ),
    ).toBe(false);
  });

  it('never delegates an owner-only endpoint through a custom permission', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER]) };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['settings.manage'], 'DELETE', '/api/v1/organizations/current', Role.ADMIN),
      ),
    ).toBe(false);
  });

  it('allows purchase managers to read bank accounts needed for payment entry', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['purchases.manage'], 'GET', '/api/v1/banking/accounts', Role.MEMBER),
      ),
    ).toBe(true);
  });

  it('maps audit logs to user-view access instead of settings management', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER, Role.ADMIN, Role.AUDITOR]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['users.view'], 'GET', '/api/v1/organizations/current/audit-logs', Role.MEMBER),
      ),
    ).toBe(true);
  });

  it('allows settings managers to read members needed for branch assignment', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER, Role.ADMIN, Role.AUDITOR]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(['settings.manage'], 'GET', '/api/v1/organizations/current/users', Role.MEMBER),
      ),
    ).toBe(true);
  });

  it('applies least-privilege module permissions to built-in manager roles', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);
    const managerContext = (role: Role, permissions: string[], url: string) =>
      ({
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            url,
            user: { role, permissions },
          }),
        }),
      }) as unknown as ExecutionContext;

    expect(
      guard.canActivate(
        managerContext(Role.FINANCE_MANAGER, ['accounting.manage'], '/api/v1/accounting/journals'),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(
        managerContext(Role.FINANCE_MANAGER, ['accounting.manage'], '/api/v1/sales/quotations'),
      ),
    ).toBe(false);
  });

  it('does not let a manager permission override an owner-only endpoint', () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER]) };
    const guard = new RolesGuard(reflector as unknown as Reflector);
    const context = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'DELETE',
          url: '/api/v1/organizations/current',
          user: { role: Role.FINANCE_MANAGER, permissions: ['settings.manage'] },
        }),
      }),
    } as unknown as ExecutionContext;

    expect(guard.canActivate(context)).toBe(false);
  });

  it('reserves self-approval policy administration for system owners and admins', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([Role.OWNER, Role.ADMIN]),
    };
    const context = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'PATCH',
          url: '/api/v1/workflow/approval-policies',
          user: {
            role: Role.ADMIN,
            customRoleId: 'custom-admin-based-role',
            permissions: ['settings.manage'],
          },
        }),
      }),
    } as unknown as ExecutionContext;

    expect(new RolesGuard(reflector as unknown as Reflector).canActivate(context)).toBe(false);
  });

  it('separates report export from report management and lets viewers query AI', () => {
    const reportMutationRoles = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const mutationGuard = new RolesGuard(reportMutationRoles as unknown as Reflector);

    expect(
      mutationGuard.canActivate(
        context(['reports.export'], 'POST', '/api/v1/insights/saved-reports'),
      ),
    ).toBe(false);
    expect(
      mutationGuard.canActivate(
        context(['reports.manage'], 'POST', '/api/v1/insights/saved-reports'),
      ),
    ).toBe(true);

    const queryGuard = new RolesGuard(
      { getAllAndOverride: jest.fn().mockReturnValue(undefined) } as unknown as Reflector,
    );
    expect(
      queryGuard.canActivate(
        context(['reports.view'], 'POST', '/api/v1/insights/ai/query'),
      ),
    ).toBe(true);
  });

  it('restricts saved-report and workbook deletion to system owners and admins', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);

    expect(
      guard.canActivate(
        context(
          ['reports.manage'],
          'DELETE',
          '/api/v1/insights/saved-reports/report-id',
        ),
      ),
    ).toBe(false);
    expect(
      guard.canActivate(
        context(
          ['reports.manage'],
          'DELETE',
          '/api/v1/insights/workbooks/workbook-id',
        ),
      ),
    ).toBe(false);
    const managerContext = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'DELETE',
          url: '/api/v1/insights/saved-reports/report-id',
          user: { role: Role.FINANCE_MANAGER, permissions: ['reports.manage'] },
        }),
      }),
    } as unknown as ExecutionContext;
    expect(guard.canActivate(managerContext)).toBe(false);
  });

  it('does not treat a manager role’s report-export permission as report management', () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValue([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT]),
    };
    const guard = new RolesGuard(reflector as unknown as Reflector);
    const managerContext = (role: Role, permissions: string[]) =>
      ({
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            url: '/api/v1/insights/saved-reports',
            user: { role, permissions },
          }),
        }),
      }) as unknown as ExecutionContext;

    expect(
      guard.canActivate(
        managerContext(Role.SALES_MANAGER, ['reports.view', 'reports.export']),
      ),
    ).toBe(false);
    expect(
      guard.canActivate(
        managerContext(Role.FINANCE_MANAGER, ['reports.view', 'reports.manage']),
      ),
    ).toBe(true);
  });
});
