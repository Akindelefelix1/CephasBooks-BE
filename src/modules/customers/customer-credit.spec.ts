import { ForbiddenException } from '@nestjs/common';
import {
  requireCreditLimitAdjustmentPermission,
  requireCreditOverride,
  requireInitialCreditLimitPermission,
} from './customer-credit.ts';

describe('customer credit permissions', () => {
  it('keeps initial limit assignment separate from later adjustments', () => {
    expect(() => requireInitialCreditLimitPermission({
      role: 'ACCOUNTANT',
      customRoleId: 'custom-role',
      permissions: ['credit.limit.adjust'],
    })).toThrow(ForbiddenException);
    expect(() => requireCreditLimitAdjustmentPermission({
      role: 'ACCOUNTANT',
      customRoleId: 'custom-role',
      permissions: ['credit.limit.create'],
    })).toThrow(ForbiddenException);
    expect(() => requireInitialCreditLimitPermission({
      role: 'MEMBER',
      permissions: ['credit.limit.approve'],
    })).toThrow(ForbiddenException);
    expect(() => requireCreditLimitAdjustmentPermission({
      role: 'MEMBER',
      permissions: ['credit.limit.approve'],
    })).toThrow(ForbiddenException);
    expect(() => requireInitialCreditLimitPermission({
      role: 'ACCOUNTANT',
    })).not.toThrow();
    expect(() => requireInitialCreditLimitPermission({
      role: 'MEMBER',
      permissions: ['credit.limit.create'],
    })).not.toThrow();
    expect(() => requireCreditLimitAdjustmentPermission({
      role: 'MEMBER',
      permissions: ['credit.limit.adjust'],
    })).not.toThrow();
  });

  it('does not treat credit-limit management as approval authority', () => {
    expect(() => requireCreditOverride({
      role: 'APPROVER',
      customRoleId: 'custom-role',
      permissions: ['credit.limit.create', 'credit.limit.adjust'],
    }, true, 'Approved after review')).toThrow(ForbiddenException);
    expect(() => requireCreditOverride({
      role: 'MEMBER',
      permissions: ['credit.limit.approve'],
    }, true, 'Approved after review')).not.toThrow();
  });
});
