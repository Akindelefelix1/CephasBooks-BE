import { isSystemOwnerOrAdmin } from './offline.service.ts';

describe('isSystemOwnerOrAdmin', () => {
  it('limits privileged offline resources to built-in owner and admin roles', () => {
    expect(isSystemOwnerOrAdmin({ role: 'OWNER' })).toBe(true);
    expect(isSystemOwnerOrAdmin({ role: 'ADMIN' })).toBe(true);
    expect(isSystemOwnerOrAdmin({ role: 'ADMIN', customRoleId: 'custom-role' })).toBe(false);
    expect(isSystemOwnerOrAdmin({ role: 'FINANCE_MANAGER' })).toBe(false);
  });
});
