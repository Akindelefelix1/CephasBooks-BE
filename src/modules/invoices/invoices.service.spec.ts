import { Prisma } from '@prisma/client';
import { jest } from '@jest/globals';
import { InvoiceDeliveryException, InvoicesService } from './invoices.service.ts';

describe('InvoicesService', () => {
  it('reverses a sent invoice journal and audits the void while holding the customer lock', async () => {
    const invoice = {
      id: 'invoice-a',
      customerId: 'customer-a',
      number: 'INV-00001',
      status: 'SENT',
      paidAmount: new Prisma.Decimal(0),
      creditedAmount: new Prisma.Decimal(0),
      payments: [],
      creditNotes: [],
    };
    const journal = {
      id: 'journal-a',
      status: 'POSTED',
      lines: [{ accountId: 'account-a', debit: 10, credit: 0 }],
      total: new Prisma.Decimal(10),
    };
    const reversal = { id: 'reversal-a', reversedJournalId: journal.id };
    const findInvoice = jest
      .fn()
      .mockResolvedValueOnce({ customerId: invoice.customerId })
      .mockResolvedValueOnce(invoice);
    const findJournal = jest
      .fn()
      .mockResolvedValueOnce(journal)
      .mockResolvedValueOnce(journal)
      .mockResolvedValueOnce(null);
    const createJournal = jest.fn().mockResolvedValue(reversal);
    const updateInvoice = jest.fn().mockResolvedValue({ ...invoice, status: 'VOID' });
    const updateJournal = jest.fn().mockResolvedValue({ ...journal, status: 'REVERSED' });
    const updateJournalMany = jest.fn().mockResolvedValue({ count: 0 });
    const createAuditLog = jest.fn().mockResolvedValue({});
    const executeRaw = jest.fn().mockResolvedValue(1);
    const transaction = {
      $executeRaw: executeRaw,
      invoice: { findFirst: findInvoice, update: updateInvoice },
      journal: {
        findFirst: findJournal,
        create: createJournal,
        update: updateJournal,
        updateMany: updateJournalMany,
      },
      auditLog: { create: createAuditLog },
    };
    const service = new InvoicesService({
      $transaction: jest.fn().mockImplementation((operation) => operation(transaction)),
    } as never);

    await expect(
      service.void('org-a', invoice.id, { id: 'actor-a', role: 'OWNER' }, 'Entered in error'),
    ).resolves.toMatchObject({ status: 'VOID', voided: true });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(createJournal.mock.calls[0]?.[0]).toHaveProperty(
      'data.number',
      `AUTO-REV-INVOICE-${invoice.id}`,
    );
    expect(createJournal.mock.calls[0]?.[0]).toHaveProperty('data.reversedJournalId', journal.id);
    expect(updateJournal).toHaveBeenCalledWith({
      where: { id: journal.id },
      data: { status: 'REVERSED' },
    });
    expect(updateJournalMany).toHaveBeenCalled();
    expect(createAuditLog.mock.calls[0]?.[0]).toHaveProperty('data.action', 'INVOICE_VOIDED');
    expect(createAuditLog.mock.calls[0]?.[0]).toHaveProperty('data.entityId', invoice.id);
  });

  it('rejects invoice voiding while a payment remains recorded', async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce({ customerId: 'customer-a' })
      .mockResolvedValueOnce({
        id: 'invoice-a',
        status: 'SENT',
        paidAmount: new Prisma.Decimal(10),
        creditedAmount: new Prisma.Decimal(0),
        payments: [{ id: 'payment-a' }],
        creditNotes: [],
      });
    const updateInvoice = jest.fn();
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      invoice: { findFirst, update: updateInvoice },
      journal: { findFirst: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    const service = new InvoicesService({
      $transaction: jest.fn().mockImplementation((operation) => operation(transaction)),
    } as never);

    await expect(
      service.void('org-a', 'invoice-a', { id: 'actor-a', role: 'OWNER' }, 'Entered in error'),
    ).rejects.toThrow('Reverse or refund all payments');
    expect(updateInvoice).not.toHaveBeenCalled();
  });

  it('derives and stores a term for legacy clients that only send a due date', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request.data));
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'customer',
          branchId: null,
          paymentTermsDays: 30,
        }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create,
      },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);

    await service.create(
      'org-a',
      { id: 'actor-a', role: 'OWNER' },
      {
        customerId: 'customer',
        issueDate: '2026-09-28',
        dueDate: '2026-10-28',
        items: [
          {
            name: 'Books',
            description: 'Printed books',
            quantity: 1,
            unitPrice: 100,
            taxRate: 0,
          },
        ],
      },
    );

    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.paymentTerms).toBe('Net 30');
    expect(data.paymentTermsDays).toBe(30);
    expect(data.createdById).toBe('actor-a');
  });

  it('rejects due dates and periods that conflict with the selected preset terms', async () => {
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: 'customer', branchId: null }),
      },
    } as never);
    const base = {
      customerId: 'customer',
      issueDate: '2026-09-28',
      dueDate: '2026-10-28',
      paymentTerms: 'Net 30',
      paymentTermsDays: 30,
      items: [],
    };

    await expect(
      service.create(
        'org-a',
        { id: 'actor-a', role: 'OWNER' },
        {
          ...base,
          paymentTermsDays: 45,
        },
      ),
    ).rejects.toThrow('selected payment term does not match');

    await expect(
      service.create(
        'org-a',
        { id: 'actor-a', role: 'OWNER' },
        {
          ...base,
          dueDate: '2026-10-27',
        },
      ),
    ).rejects.toThrow('Due date must match');
  });

  it('persists shipping details and includes shipping in the invoice total', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request.data));
    const transaction = jest
      .fn()
      .mockImplementation((operation) => operation({ invoice: { create } }));
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: 'customer', branchId: null }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create,
      },
      $transaction: transaction,
    } as never);

    await service.create(
      'org-a',
      { id: 'actor-a', role: 'OWNER' },
      {
        customerId: 'customer',
        status: 'DRAFT',
        currency: 'NGN',
        issueDate: '2026-09-28',
        dueDate: '2026-10-28',
        paymentTerms: '1/10 Net 30',
        paymentTermsDays: 30,
        shippingAddress: '12 Example Street, Lagos',
        shippingAmount: 2500,
        notes: 'Thank you for your order.',
        items: [
          {
            name: 'Books',
            description: 'Printed books',
            quantity: 2,
            unitPrice: 10000,
            taxRate: 7.5,
          },
        ],
      },
    );

    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.shippingAddress).toBe('12 Example Street, Lagos');
    expect(data.paymentTerms).toBe('1/10 Net 30');
    expect(data.paymentTermsDays).toBe(30);
    expect((data.dueDate as Date).toISOString().slice(0, 10)).toBe('2026-10-28');
    expect((data.shippingAmount as Prisma.Decimal).toString()).toBe('2500');
    expect((data.subtotal as Prisma.Decimal).toString()).toBe('20000');
    expect((data.taxTotal as Prisma.Decimal).toString()).toBe('1500');
    expect((data.total as Prisma.Decimal).toString()).toBe('24000');
    const items = (
      data.items as {
        create: Array<{ lineTotal: Prisma.Decimal; taxAmount: Prisma.Decimal }>;
      }
    ).create;
    expect(items[0]?.lineTotal.toString()).toBe('20000');
    expect(items[0]?.taxAmount.toString()).toBe('1500');
  });

  it('returns an explicit email failure after saving an invoice so offline sync can retry delivery only', async () => {
    const create = jest.fn().mockImplementation((request) =>
      Promise.resolve({
        ...request.data,
        id: 'invoice-1',
      }),
    );
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'customer',
          branchId: null,
          paymentTermsDays: 30,
          email: 'customer@example.com',
        }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create,
      },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);
    jest.spyOn(service, 'send').mockRejectedValue(new InvoiceDeliveryException());

    const result = await service.create(
      'org-a',
      { id: 'actor-a', role: 'OWNER' },
      {
        customerId: 'customer',
        issueDate: '2026-09-28',
        sendEmail: true,
        items: [
          {
            name: 'Books',
            description: 'Printed books',
            quantity: 1,
            unitPrice: 100,
            taxRate: 0,
          },
        ],
      },
    );

    expect(result).toMatchObject({
      id: 'invoice-1',
      status: 'SENT',
      emailSent: false,
      emailError:
        'Invoice was saved, but email delivery failed. Verify email configuration and retry sending.',
    });
  });

  it('rejects send requests before creating an invoice when the customer has no email', async () => {
    const create = jest.fn();
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'customer',
          branchId: null,
          paymentTermsDays: 30,
          email: null,
        }),
      },
      invoice: { create },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);

    await expect(
      service.create(
        'org-a',
        { id: 'actor-a', role: 'OWNER' },
        {
          customerId: 'customer',
          issueDate: '2026-09-28',
          sendEmail: true,
          items: [
            {
              name: 'Books',
              description: 'Printed books',
              quantity: 1,
              unitPrice: 100,
              taxRate: 0,
            },
          ],
        },
      ),
    ).rejects.toThrow('This customer does not have an email address');
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects send requests in a foreign currency before creating an invoice', async () => {
    const create = jest.fn();
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'customer',
          branchId: null,
          paymentTermsDays: 30,
          email: 'customer@example.com',
        }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      invoice: { findMany: jest.fn().mockResolvedValue([]), create },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);

    await expect(
      service.create(
        'org-a',
        { id: 'actor-a', role: 'OWNER' },
        {
          customerId: 'customer',
          currency: 'USD',
          issueDate: '2026-09-28',
          sendEmail: true,
          items: [
            {
              name: 'Books',
              description: 'Printed books',
              quantity: 1,
              unitPrice: 100,
              taxRate: 0,
            },
          ],
        },
      ),
    ).rejects.toThrow('Invoices must use the organization base currency before sending');
    expect(create).not.toHaveBeenCalled();
  });

  it('sends an over-limit invoice without requiring a credit override approval', async () => {
    const draft = {
      id: 'invoice-a',
      status: 'DRAFT',
      number: 'INV-00001',
      currency: 'NGN',
      paymentTerms: 'Net 30',
      issueDate: new Date('2026-09-28T00:00:00.000Z'),
      dueDate: new Date('2026-10-28T00:00:00.000Z'),
      subtotal: new Prisma.Decimal(100),
      taxTotal: new Prisma.Decimal(0),
      shippingAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      paidAmount: new Prisma.Decimal(0),
      creditedAmount: new Prisma.Decimal(0),
      notes: null,
      shippingAddress: null,
      customerId: 'customer-a',
      customer: {
        displayName: 'Customer',
        email: 'customer@example.com',
        creditLimit: new Prisma.Decimal(0),
      },
      organization: { name: 'Example Books', onboardingData: {} },
      items: [],
    };
    const sent = { ...draft, status: 'SENT' };
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }) },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(draft),
        update: jest.fn().mockResolvedValue(sent),
      },
      journal: { findFirst: jest.fn().mockResolvedValue({ id: 'existing-journal' }) },
    };
    const sendEmail = jest.fn().mockResolvedValue(undefined);
    const service = new InvoicesService(
      {
        invoice: {
          findFirst: jest.fn().mockResolvedValue(draft),
          findMany: jest.fn().mockResolvedValue([sent]),
        },
        paymentReceived: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn().mockImplementation((operation) => operation(tx)),
      } as never,
      undefined,
      { send: sendEmail } as never,
    );

    await expect(
      service.send('org-a', draft.id, { id: 'creator', role: 'OWNER' }),
    ).resolves.toEqual({ sent: true });
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: draft.id },
      data: { status: 'SENT' },
    });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
  it('surfaces provider errors as retryable invoice delivery failures', async () => {
    const invoice = {
      id: 'invoice-1',
      status: 'SENT',
      number: 'INV-00001',
      currency: 'NGN',
      paymentTerms: 'Net 30',
      issueDate: new Date('2026-09-28T00:00:00.000Z'),
      dueDate: new Date('2026-10-28T00:00:00.000Z'),
      subtotal: new Prisma.Decimal(100),
      taxTotal: new Prisma.Decimal(0),
      shippingAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      paidAmount: new Prisma.Decimal(0),
      creditedAmount: new Prisma.Decimal(0),
      notes: null,
      shippingAddress: null,
      customerId: 'customer',
      customer: { displayName: 'Customer', email: 'customer@example.com' },
      organization: { name: 'Example Books' },
      items: [],
    };
    const mail = { send: jest.fn().mockRejectedValue(new Error('provider timeout')) };
    const service = new InvoicesService(
      {
        invoice: {
          findFirst: jest.fn().mockResolvedValue(invoice),
          findMany: jest.fn().mockResolvedValue([invoice]),
        },
        paymentReceived: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
      undefined,
      mail as never,
    );

    await expect(
      service.send('org-a', 'invoice-1', { id: 'actor-a', role: 'OWNER' }),
    ).rejects.toBeInstanceOf(InvoiceDeliveryException);
  });

  it('uses the tax rate version effective on the invoice issue date', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request.data));
    const service = new InvoicesService({
      customer: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'customer', branchId: null, paymentTermsDays: 30 }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          baseCurrency: 'NGN',
          countryCode: 'NG',
          taxJurisdiction: null,
        }),
      },
      taxRate: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'rate-id',
            organizationId: 'org-a',
            countryCode: 'NG',
            jurisdiction: null,
            name: 'Standard VAT',
            rate: new Prisma.Decimal(10),
            description: null,
            isActive: true,
            isDefault: true,
            version: 2,
            effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
            effectiveTo: null,
            revisions: [
              {
                id: 'revision-id',
                taxRateId: 'rate-id',
                countryCode: 'NG',
                jurisdiction: null,
                name: 'Standard VAT',
                rate: new Prisma.Decimal(7.5),
                description: null,
                isActive: true,
                isDefault: true,
                version: 1,
                effectiveFrom: new Date('2020-01-01T00:00:00.000Z'),
                effectiveTo: new Date('2026-06-30T00:00:00.000Z'),
                createdAt: new Date('2026-07-01T00:00:00.000Z'),
              },
            ],
          },
        ]),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create,
      },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);

    await service.create(
      'org-a',
      { id: 'actor-a', role: 'OWNER' },
      {
        customerId: 'customer',
        issueDate: '2026-06-30',
        dueDate: '2026-07-30',
        paymentTerms: 'Net 30',
        paymentTermsDays: 30,
        items: [
          {
            name: 'Books',
            description: 'Printed books',
            quantity: 1,
            unitPrice: 100,
            taxRateId: 'rate-id',
            taxRateVersion: 1,
            taxRate: 10,
          },
        ],
      },
    );

    const data = (
      create.mock.calls[0]?.[0] as {
        data: { items: { create: Array<{ taxRate: Prisma.Decimal; taxRateVersion: number }> } };
      }
    ).data;
    expect(data.items.create[0]?.taxRate.toString()).toBe('7.5');
    expect(data.items.create[0]?.taxRateVersion).toBe(1);
  });

  it('rejects a tax rate version that is not effective on the invoice issue date', async () => {
    const service = new InvoicesService({
      customer: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'customer', branchId: null, paymentTermsDays: 30 }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          baseCurrency: 'NGN',
          countryCode: 'NG',
          taxJurisdiction: null,
        }),
      },
      taxRate: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'rate-id',
            countryCode: 'NG',
            jurisdiction: null,
            name: 'Standard VAT',
            rate: new Prisma.Decimal(10),
            description: null,
            isActive: true,
            isDefault: true,
            version: 2,
            effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
            effectiveTo: null,
            revisions: [
              {
                id: 'revision-id',
                taxRateId: 'rate-id',
                countryCode: 'NG',
                jurisdiction: null,
                name: 'Standard VAT',
                rate: new Prisma.Decimal(7.5),
                description: null,
                isActive: true,
                isDefault: true,
                version: 1,
                effectiveFrom: new Date('2020-01-01T00:00:00.000Z'),
                effectiveTo: new Date('2026-06-30T00:00:00.000Z'),
                createdAt: new Date('2026-07-01T00:00:00.000Z'),
              },
            ],
          },
        ]),
      },
    } as never);

    await expect(
      service.create(
        'org-a',
        { id: 'actor-a', role: 'OWNER' },
        {
          customerId: 'customer',
          issueDate: '2026-07-01',
          dueDate: '2026-07-31',
          paymentTerms: 'Net 30',
          paymentTermsDays: 30,
          items: [
            {
              name: 'Books',
              description: 'Printed books',
              quantity: 1,
              unitPrice: 100,
              taxRateId: 'rate-id',
              taxRateVersion: 1,
              taxRate: 7.5,
            },
          ],
        },
      ),
    ).rejects.toThrow('not effective on the invoice issue date');
  });

  it('derives and stores terms when older clients only submit a due date', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request.data));
    const service = new InvoicesService({
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'customer',
          branchId: null,
          paymentTermsDays: 30,
        }),
      },
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        create,
      },
      $transaction: jest.fn().mockImplementation((operation) => operation({ invoice: { create } })),
    } as never);

    await service.create(
      'org-a',
      { id: 'actor-a', role: 'OWNER' },
      {
        customerId: 'customer',
        issueDate: '2026-09-28',
        dueDate: '2026-10-28',
        items: [
          {
            name: 'Books',
            description: 'Printed books',
            quantity: 1,
            unitPrice: 100,
            taxRate: 0,
          },
        ],
      },
    );

    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.paymentTerms).toBe('Net 30');
    expect(data.paymentTermsDays).toBe(30);
  });
});
