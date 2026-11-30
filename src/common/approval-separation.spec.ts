import { ForbiddenException } from '@nestjs/common';
import { jest } from '@jest/globals';
import { assertMakerChecker } from './approval-separation.ts';

describe('assertMakerChecker', () => {
  it('compares actor IDs and allows self-approval only under the matching policy', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ allowSelfApproval: true });
    const db = { approvalPolicy: { findUnique } } as never;

    await expect(
      assertMakerChecker(db, 'org-a', 'CREDIT_OVERRIDE', 'user-1', 'user-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      assertMakerChecker(db, 'org-a', 'CREDIT_OVERRIDE', 'user-1', 'user-1'),
    ).resolves.toBeUndefined();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('does not require a self-approval exception for a different approver', async () => {
    const findUnique = jest.fn();
    await expect(
      assertMakerChecker(
        { approvalPolicy: { findUnique } } as never,
        'org-a',
        'CREDIT_OVERRIDE',
        'creator-id',
        'approver-id',
      ),
    ).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });
});
