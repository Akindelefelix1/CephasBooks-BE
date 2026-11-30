import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { jest } from '@jest/globals';
import { WorkflowService } from './workflow.service.ts';

describe('WorkflowService', () => {
  it('rejects documents larger than five megabytes', async () => {
    const create = jest.fn();
    const service = new WorkflowService({ documentRecord: { create } } as never);
    await expect(
      service.createDocument('org-a', {
        name: 'large.pdf',
        category: 'Other',
        mimeType: 'application/pdf',
        contentBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not expose a document from another organisation', async () => {
    const service = new WorkflowService({
      documentRecord: { findFirst: jest.fn().mockResolvedValue(null) },
    } as never);
    await expect(service.download('org-a', 'foreign')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('only decides pending approvals', async () => {
    const update = jest.fn();
    const service = new WorkflowService({
      approvalRequest: {
        findFirst: jest.fn().mockResolvedValue({ id: 'approval', status: 'APPROVED' }),
        update,
      },
    } as never);
    await expect(
      service.decide(
        'org-a',
        'approval',
        { role: 'APPROVER', email: 'approver@example.com' } as never,
        { status: 'REJECTED' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('enforces the assigned approval role', async () => {
    const update = jest.fn();
    const service = new WorkflowService({
      approvalRequest: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'approval', status: 'PENDING', assignedRole: 'OWNER' }),
        update,
      },
    } as never);
    await expect(
      service.decide(
        'org-a',
        'approval',
        { role: 'APPROVER', email: 'approver@example.com' } as never,
        { status: 'APPROVED' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('prevents a requester from approving their own request by default', async () => {
    const update = jest.fn();
    const service = new WorkflowService({
      approvalRequest: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'approval',
          status: 'PENDING',
          assignedRole: 'APPROVER',
          entityType: 'BILL',
          requestedBy: 'maker@example.com',
        }),
        update,
      },
      approvalPolicy: { findUnique: jest.fn().mockResolvedValue(null) },
    } as never);

    await expect(
      service.decide(
        'org-a',
        'approval',
        { role: 'APPROVER', email: 'maker@example.com' } as never,
        { status: 'APPROVED' } as never,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('allows self-approval only when the matching transaction policy permits it', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'approval', status: 'APPROVED' });
    const notification = jest.fn().mockResolvedValue({});
    const service = new WorkflowService({
      approvalRequest: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'approval',
          status: 'PENDING',
          assignedRole: 'APPROVER',
          entityType: 'BILL',
          requestedBy: 'maker@example.com',
        }),
        update,
      },
      approvalPolicy: { findUnique: jest.fn().mockResolvedValue({ allowSelfApproval: true }) },
      appNotification: { create: notification },
    } as never);

    await service.decide(
      'org-a',
      'approval',
      { role: 'APPROVER', email: 'maker@example.com' } as never,
      { status: 'APPROVED' } as never,
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ decidedBy: 'maker@example.com' }),
      }),
    );
  });

  it('audits self-approval policy changes in the same transaction', async () => {
    const auditCreate = jest.fn().mockResolvedValue({});
    const upsert = jest.fn().mockResolvedValue({
      id: 'policy-1',
      entityType: 'BILL',
      allowSelfApproval: true,
    });
    const tx = {
      approvalPolicy: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'policy-1',
          allowSelfApproval: false,
        }),
        upsert,
      },
      auditLog: { create: auditCreate },
    };
    const transaction = jest
      .fn()
      .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx));
    const service = new WorkflowService({ $transaction: transaction } as never);

    await service.updateApprovalPolicy('org-a', 'admin-id', {
      entityType: 'BILL',
      allowSelfApproval: true,
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-a',
          actorId: 'admin-id',
          action: 'APPROVAL_POLICY_UPDATED',
          metadata: expect.objectContaining({
            approvalType: 'BILL',
            previousAllowSelfApproval: false,
            allowSelfApproval: true,
          }),
        }),
      }),
    );
  });

  it('stores notification read state for the current user only', async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const service = new WorkflowService({
      membership: { findUnique: jest.fn().mockResolvedValue(null) },
      appNotification: {
        findFirst: jest.fn().mockResolvedValue({ id: 'notice', organizationId: 'org-a' }),
      },
      notificationReceipt: { upsert },
    } as never);
    await service.read('org-a', 'user-a', 'notice', true);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { notificationId_userId: { notificationId: 'notice', userId: 'user-a' } },
      }),
    );
  });

  it('runs amount workflows only when their threshold matches', async () => {
    const create = jest.fn();
    const update = jest.fn();
    const service = new WorkflowService({
      workflowRule: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'rule',
            name: 'Large invoice',
            condition: 'amount exceeds 500000',
            action: 'SEND_NOTIFICATION',
          },
        ]),
        update,
      },
      appNotification: { create },
    } as never);
    await service.executeEvent('org-a', 'INVOICE_CREATED', {
      entityType: 'INVOICE',
      entityId: 'invoice',
      reference: 'INV-1',
      title: 'Invoice',
      amount: 200000,
    });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await service.executeEvent('org-a', 'INVOICE_CREATED', {
      entityType: 'INVOICE',
      entityId: 'invoice',
      reference: 'INV-1',
      title: 'Invoice',
      amount: 600000,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
