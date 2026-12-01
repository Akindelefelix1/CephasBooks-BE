import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { jest } from '@jest/globals';
import { InsightsService } from './insights.service.ts';

const decimal = (value: number) => new Prisma.Decimal(value);

describe('InsightsService', () => {
  it('calculates reports only from posted business records', async () => {
    const db = {
      organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }) },
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            {
              total: decimal(100),
              paidAmount: decimal(40),
              creditedAmount: decimal(10),
              status: 'SENT',
              issueDate: new Date('2026-09-01'),
            },
          ]),
      },
      posSale: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { total: decimal(10) } }),
      },
      posReturn: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: decimal(2) } }),
      },
      expense: {
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest
          .fn()
          .mockResolvedValue([
            { amount: decimal(20), category: 'Travel', expenseDate: new Date('2026-09-02') },
          ]),
      },
      bill: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { total: decimal(30), paidAmount: decimal(5), issueDate: new Date('2026-09-03') },
          ]),
      },
      paymentReceived: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ amount: decimal(40), paymentDate: new Date('2026-09-04') }]),
      },
      supplierPayment: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ amount: decimal(5), paymentDate: new Date('2026-09-05') }]),
      },
      bankAccount: { findMany: jest.fn().mockResolvedValue([{ currentBalance: decimal(200) }]) },
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'p1', name: 'Fabric', costPrice: decimal(4) }]),
      },
      stockMovement: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ productId: 'p1', quantity: decimal(3), type: 'RECEIPT' }]),
      },
      project: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            {
              status: 'ACTIVE',
              budget: decimal(50),
              openingActualCost: decimal(20),
              revenue: decimal(10),
            },
          ]),
      },
    };
    const result = await new InsightsService(db as never).reports('org-a', {});
    expect(String(result.metrics.revenue)).toBe('98');
    expect(String(result.metrics.expenses)).toBe('50');
    expect(String(result.metrics.profit)).toBe('48');
    expect(String(result.metrics.receivables)).toBe('50');
    expect(String(result.metrics.inventoryValue)).toBe('12');
    expect(db.invoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({
          organizationId: 'org-a',
          status: { in: ['SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
        }),
      }),
    );
  });

  it('builds a date-filtered receivables report with customer credit exposure', async () => {
    const invoiceFindMany = jest.fn().mockResolvedValue([
      {
        customerId: 'customer-1',
        number: 'INV-001',
        issueDate: new Date('2026-09-01'),
        dueDate: new Date('2026-09-30'),
        status: 'PARTIALLY_PAID',
        currency: 'NGN',
        total: decimal(100),
        paidAmount: decimal(25),
        creditedAmount: decimal(5),
        customer: { displayName: 'Acme', creditLimit: decimal(200) },
      },
    ]);
    const invoiceGroupBy = jest.fn().mockResolvedValue([
      {
        customerId: 'customer-1',
        _sum: {
          total: decimal(150),
          paidAmount: decimal(50),
          creditedAmount: decimal(10),
        },
      },
    ]);
    const service = new InsightsService({
      organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }) },
      invoice: { findMany: invoiceFindMany, groupBy: invoiceGroupBy },
      posSale: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'sale-1',
            customerId: 'customer-1',
            receiptNumber: 'POS-001',
            createdAt: new Date('2026-09-02'),
            currency: 'NGN',
            customer: { displayName: 'Acme', creditLimit: decimal(200) },
            payments: [{ amount: decimal(20) }],
            returns: [{ creditAmount: decimal(5) }],
            creditPayments: [{ amount: decimal(5) }],
          },
        ]),
      },
    } as never);

    const report = await service.reportData('org-a', {
      type: 'RECEIVABLES',
      from: '2026-09-01',
      to: '2026-09-30',
    });

    expect(report.rows[0]).toMatchObject({
      reference: 'INV-001',
      customer: 'Acme',
      balance: '70',
      currentExposure: '100',
      creditHeadroom: '100',
    });
    expect(report.rows[1]).toMatchObject({
      recordType: 'POS credit',
      reference: 'POS-001',
      balance: '10',
    });
    expect(invoiceFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({
          organizationId: 'org-a',
          issueDate: {
            gte: new Date('2026-09-01T00:00:00.000Z'),
            lte: new Date('2026-09-30T00:00:00.000Z'),
          },
        }),
      }),
    );
    expect(invoiceGroupBy).toHaveBeenCalledWith(
      // Jest's asymmetric matcher is intentionally dynamic.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org-a' }) }),
    );
  });

  it('rejects unknown report types', async () => {
    const service = new InsightsService({} as never);
    await expect(service.reportData('org-a', { type: 'UNSUPPORTED' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('includes POS sales and returns in the filtered profit and loss report', async () => {
    const posSaleFindMany = jest.fn().mockResolvedValue([
      {
        receiptNumber: 'POS-001',
        createdAt: new Date('2026-09-30T15:00:00.000Z'),
        currency: 'NGN',
        total: decimal(100),
        taxTotal: decimal(7.5),
        customer: { displayName: 'Acme' },
      },
    ]);
    const posReturnFindMany = jest.fn().mockResolvedValue([
      {
        amount: decimal(20),
        createdAt: new Date('2026-09-30T16:00:00.000Z'),
        sale: {
          receiptNumber: 'POS-001',
          currency: 'NGN',
          customer: { displayName: 'Acme' },
        },
      },
    ]);
    const service = new InsightsService({
      organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }) },
      invoice: { findMany: jest.fn().mockResolvedValue([]) },
      expense: { findMany: jest.fn().mockResolvedValue([]) },
      bill: { findMany: jest.fn().mockResolvedValue([]) },
      posSale: { findMany: posSaleFindMany },
      posReturn: { findMany: posReturnFindMany },
    } as never);

    const report = await service.reportData('org-a', {
      type: 'PROFIT_LOSS',
      from: '2026-09-01',
      to: '2026-09-30',
    });

    expect(report.rows).toEqual([
      expect.objectContaining({ type: 'POS sale', income: '100', tax: '7.5' }),
      expect.objectContaining({ type: 'POS return', income: '-20' }),
    ]);
    expect(posSaleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-a',
          status: 'COMPLETED',
          createdAt: {
            gte: new Date('2026-09-01T00:00:00.000Z'),
            lt: new Date('2026-10-01T00:00:00.000Z'),
          },
        },
      }),
    );
  });

  it('rejects invalid and reversed saved-report date ranges', () => {
    const service = new InsightsService({ savedReport: { create: jest.fn() } } as never);
    expect(() =>
      service.createReport('org-a', {
        name: 'Bad',
        type: 'EXECUTIVE',
        dateFrom: '2026-02-30',
      } as never),
    ).toThrow(BadRequestException);
    expect(() =>
      service.createReport('org-a', {
        name: 'Reverse',
        type: 'EXECUTIVE',
        dateFrom: '2026-09-20',
        dateTo: '2026-09-10',
      } as never),
    ).toThrow(BadRequestException);
  });

  it('does not allow an import sync without a selected file', async () => {
    const service = new InsightsService({
      workbookConnection: {
        findFirst: jest
          .fn()
          .mockResolvedValue({
            id: 'sync',
            organizationId: 'org-a',
            direction: 'IMPORT',
            status: 'ACTIVE',
          }),
      },
    } as never);
    await expect(service.runSync('org-a', 'sync', {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not expose workbook connections belonging to another organisation', async () => {
    const update = jest.fn();
    const service = new InsightsService({
      workbookConnection: { findFirst: jest.fn().mockResolvedValue(null), update },
    } as never);
    await expect(service.workbookStatus('org-a', 'foreign', 'PAUSED')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(update).not.toHaveBeenCalled();
  });
});
