import { ForbiddenException } from '@nestjs/common';
import {
  requireCreditLimitAdjustmentPermission,
  requireCreditOverride,
  requireInitialCreditLimitPermission,
} from './customer-credit.ts';

describe('customer credit role access', () => {
  it('allows initial credit limits and adjustments to finance roles', () => {
    expect(() => requireInitialCreditLimitPermission({ role: 'ACCOUNTANT' })).not.toThrow();
    expect(() => requireCreditLimitAdjustmentPermission({ role: 'ACCOUNTANT' })).not.toThrow();
    expect(() => requireInitialCreditLimitPermission({ role: 'MEMBER' })).toThrow(ForbiddenException);
    expect(() => requireCreditLimitAdjustmentPermission({ role: 'MEMBER' })).toThrow(ForbiddenException);
  });

  it('keeps credit-limit exceptions restricted to approvers and administrators', () => {
    expect(() => requireCreditOverride({ role: 'ACCOUNTANT' }, true, 'Approved after review'))
      .toThrow(ForbiddenException);
    expect(() => requireCreditOverride({ role: 'MEMBER' }, true, 'Approved after review'))
      .toThrow(ForbiddenException);
    expect(() => requireCreditOverride({ role: 'APPROVER' }, true, 'Approved after review'))
      .not.toThrow();
  });
});
