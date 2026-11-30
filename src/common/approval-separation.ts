import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type ApprovalPolicyClient = Pick<Prisma.TransactionClient, 'approvalPolicy'>;

export async function assertMakerChecker(
  db: ApprovalPolicyClient,
  organizationId: string,
  entityType: string,
  creatorIdentity: string | null | undefined,
  approverIdentity: string,
) {
  if (!creatorIdentity?.trim())
    throw new ForbiddenException(
      'The transaction creator is not recorded, so this transaction cannot be approved.',
    );
  if (creatorIdentity.trim().toLowerCase() !== approverIdentity.trim().toLowerCase()) return;

  const policy = await db.approvalPolicy.findUnique({
    where: { organizationId_entityType: { organizationId, entityType } },
    select: { allowSelfApproval: true },
  });
  if (!policy?.allowSelfApproval)
    throw new ForbiddenException('You cannot approve a transaction you created.');
}

export function assertDifferentActors(
  actorEmail: string,
  otherActors: Array<{ email: string | null | undefined; duty: string }>,
) {
  const actor = actorEmail.trim().toLowerCase();
  const conflict = otherActors.find(
    ({ email }) => email?.trim().toLowerCase() === actor,
  );
  if (conflict)
    throw new ForbiddenException(
      `The ${conflict.duty} cannot also process this transaction.`,
    );
}
