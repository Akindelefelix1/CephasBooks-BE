import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../decorators/roles.decorator.ts';
import type { AuthUser } from '../decorators/current-user.decorator.ts';
import { MANAGER_ROLES } from '../role-permissions.ts';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const request = context
      .switchToHttp()
      .getRequest<{ user: AuthUser; method: string; url: string }>();
    const user = request.user;
    const role = user.role as Role;
    const managerRole = MANAGER_ROLES.has(role);
    if (!user.customRoleId && !managerRole) return !roles?.length || roles.includes(role);
    if (/\/workflow\/approval-policies(?:\/|\?|$)/.test(request.url))
      return !user.customRoleId && (role === Role.OWNER || role === Role.ADMIN);
    if (
      request.method === 'DELETE' &&
      /\/insights\/(?:saved-reports|workbooks)\/[^/?]+(?:\?|$)/.test(request.url)
    )
      return !user.customRoleId && (role === Role.OWNER || role === Role.ADMIN);
    if (roles?.length === 1 && roles[0] === Role.OWNER)
      return role === Role.OWNER && !user.customRoleId;
    if (!user.customRoleId && roles?.includes(role)) return true;
    // POS sales need a read-only catalogue and warehouse list to select stock.
    // This does not grant access to inventory mutations or expose inventory UI.
    if (
      request.method === 'GET' &&
      /\/operations\/(products|warehouses)(?:\/|\?|$)/.test(request.url) &&
      user.permissions?.includes('sales.view')
    )
      return true;
    if (
      request.method === 'GET' &&
      /\/operations\/(tax-rates|tax-configuration)(?:\/|\?|$)/.test(request.url) &&
      (user.permissions?.includes('sales.view') || user.permissions?.includes('tax.manage'))
    )
      return true;
    // Purchase entry needs the account selector, but not transaction or balance
    // management. Keep this dependency read-only and limited to account lists.
    if (
      request.method === 'GET' &&
      /\/banking\/accounts(?:\/|\?|$)/.test(request.url) &&
      user.permissions?.includes('purchases.manage')
    )
      return true;
    // Branch configuration uses members and roles for manager assignment.
    if (
      request.method === 'GET' &&
      /\/organizations\/current\/(users|roles)(?:\/|\?|$)/.test(request.url) &&
      user.permissions?.includes('settings.manage')
    )
      return true;
    const required = this.permissionFor(request.method, request.url);
    if (required) {
      if (user.permissions?.includes(required)) return true;
      if (
        required === 'reports.view' &&
        (user.permissions?.includes('reports.export') ||
          user.permissions?.includes('reports.manage'))
      )
        return true;
      if (
        required.startsWith('banking.') &&
        required.endsWith('.view') &&
        user.permissions?.includes('banking.view')
      )
        return true;
      if (
        required.startsWith('banking.') &&
        required.endsWith('.view') &&
        user.permissions?.includes('banking.manage')
      )
        return true;
      if (
        required.startsWith('banking.') &&
        required.endsWith('.manage') &&
        user.permissions?.includes('banking.manage')
      )
        return true;
      return false;
    }
    return !roles?.length || roles.includes(user.role as Role);
  }

  private permissionFor(method: string, url: string): string | null {
    const action = method === 'GET' ? 'view' : 'manage';
    if (
      method === 'GET' &&
      /\/banking\/transactions(?:\?|$)/.test(url) &&
      /(?:\?|&)status=UNRECONCILED(?:&|$)/.test(url)
    )
      return 'banking.reconciliation.view';
    if (/\/banking\/transactions\/.*reconciliation/.test(url))
      return `banking.reconciliation.${action}`;
    if (/\/banking\/transactions/.test(url)) return `banking.transactions.${action}`;
    if (/\/banking(?:\/|\?|$)/.test(url)) return `banking.accounts.${action}`;
    if (/\/(sales|invoices|customers|pos)(?:\/|\?|$)/.test(url)) return `sales.${action}`;
    if (/\/operations\/(tax-rates|tax-configuration)(?:\/|\?|$)/.test(url))
      return method === 'GET' ? 'inventory.view' : 'tax.manage';
    if (/\/purchases(?:\/|\?|$)/.test(url)) return `purchases.${action}`;
    if (/\/accounting(?:\/|\?|$)/.test(url)) return `accounting.${action}`;
    if (/\/operations(?:\/|\?|$)/.test(url)) return `inventory.${action}`;
    if (/\/commerce\/orders(?:\/|\?|$)/.test(url)) return `sales.${action}`;
    if (/\/commerce(?:\/|\?|$)/.test(url)) return `inventory.${action}`;
    if (/\/insights\/ai\/query(?:\/|\?|$)/.test(url)) return 'reports.view';
    if (/\/insights\/ai\/history(?:\/|\?|$)/.test(url))
      return method === 'DELETE' ? 'reports.manage' : 'reports.view';
    if (/\/insights\/(?:saved-reports|workbooks)(?:\/|\?|$)/.test(url))
      return method === 'GET' ? 'reports.view' : 'reports.manage';
    if (/\/insights(?:\/|\?|$)/.test(url))
      return method === 'GET' ? 'reports.view' : 'reports.manage';
    if (/\/workflow\/approvals(?:\/|\?|$)/.test(url)) return 'approvals.review';
    if (/\/organizations\/current\/(users|roles)(?:\/|\?|$)/.test(url)) return `users.${action}`;
    if (/\/organizations\/current\/audit-logs(?:\/|\?|$)/.test(url)) return 'users.view';
    // Every authenticated member needs the completed/onboarding state after
    // login. Mutating onboarding routes remain protected by their @Roles
    // decorators and the settings permission below.
    if (method === 'GET' && /\/organizations\/current\/onboarding(?:\/|\?|$)/.test(url))
      return null;
    if (/\/organizations\/current(?:\/|\?|$)/.test(url)) return 'settings.manage';
    return null;
  }
}
