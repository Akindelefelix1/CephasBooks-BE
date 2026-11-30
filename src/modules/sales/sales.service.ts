import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SalesDocumentStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.ts';
import { MailService } from '../mail/mail.service.ts';
import { CreditNoteDto, CreateQuotationDto, PaymentDto } from './dto/sales.dto.ts';
import { assertBranch } from '../../common/branch-scope.ts';
import { postAutomaticJournal, reverseAutomaticJournal } from '../../common/automatic-accounting.ts';
import { lockCustomerCredit } from '../customers/customer-credit.ts';
import { addPaymentTermDays, paymentTermLabel } from '../../common/payment-terms.ts';
@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail?: MailService,
  ) {}
  private totals(items: Array<{ quantity: number; unitPrice: number; taxRate?: number }>) {
    const subtotal = items.reduce(
      (s, x) => s.add(new Prisma.Decimal(x.quantity).mul(x.unitPrice)),
      new Prisma.Decimal(0),
    );
    const total = items.reduce((s, x) => {
      const base = new Prisma.Decimal(x.quantity).mul(x.unitPrice);
      return s.add(base.add(base.mul(x.taxRate ?? 0).div(100).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)));
    }, new Prisma.Decimal(0));
    return { subtotal, taxTotal: total.sub(subtotal), total };
  }
  private async taxSnapshots(org: string, items: CreateQuotationDto['items']) {
    const ids = [...new Set(items.flatMap((item) => item.taxRateId ? [item.taxRateId] : []))];
    const rates = ids.length
      ? await this.prisma.taxRate.findMany({ where: { organizationId: org, id: { in: ids } } })
      : [];
    const byId = new Map(rates.map((rate) => [rate.id, rate]));
    const revisions = ids.length
      ? await this.prisma.taxRateRevision.findMany({ where: { taxRateId: { in: ids } } })
      : [];
    const revisionByVersion = new Map(revisions.map((revision) => [`${revision.taxRateId}:${revision.version}`, revision]));
    return items.map((item) => {
      const configured = item.taxRateId ? byId.get(item.taxRateId) : undefined;
      if (item.taxRateId && !configured)
        throw new BadRequestException('Selected tax rate does not belong to this organization');
      const snapshot = item.taxRateVersion === undefined || !configured
        ? configured
        : configured.version === item.taxRateVersion
          ? configured
          : revisionByVersion.get(`${configured.id}:${item.taxRateVersion}`);
      if (item.taxRateId && item.taxRateVersion !== undefined && !snapshot)
        throw new BadRequestException('The selected tax rate version is no longer available. Refresh the tax selection and try again.');
      const rate = snapshot?.rate ?? new Prisma.Decimal(item.taxRate ?? 0);
      const amount = new Prisma.Decimal(item.quantity).mul(item.unitPrice).mul(rate).div(100)
        .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      return {
        ...item,
        taxRate: rate.toNumber(),
        taxRateId: configured?.id ?? null,
        taxRateVersion: snapshot?.version ?? item.taxRateVersion ?? null,
        taxName: snapshot?.name || item.taxName?.trim() || (rate.gt(0) ? 'Custom tax' : 'No tax'),
        taxAmount: amount.toNumber(),
      };
    });
  }
  private filter(org: string, q: Record<string, string>) {
    return {
      organizationId: org,
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' as const } },
              { customer: { displayName: { contains: q.search, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
      ...(q.status ? { status: q.status as never } : {}),
    };
  }
  async summary(org: string) {
    const [customers, quotes, invoices, generalPayments, projectPayments, credits] = await this.prisma.$transaction([
      this.prisma.customer.count({ where: { organizationId: org, isActive: true } }),
      this.prisma.quotation.count({
        where: { organizationId: org, status: { notIn: ['CONVERTED', 'VOID'] } },
      }),
      this.prisma.invoice.aggregate({
        where: { organizationId: org, status: { notIn: ['DRAFT', 'VOID'] } },
        _sum: { total: true, paidAmount: true, creditedAmount: true },
      }),
      this.prisma.paymentReceived.aggregate({
        where: { organizationId: org, projectId: null },
        _sum: { amount: true },
      }),
      this.prisma.paymentReceived.aggregate({
        where: { organizationId: org, projectId: { not: null } },
        _sum: { amount: true },
      }),
      this.prisma.creditNote.aggregate({
        where: { organizationId: org, isVoid: false },
        _sum: { amount: true },
      }),
    ]);
    const total = invoices._sum.total ?? new Prisma.Decimal(0),
      paid = invoices._sum.paidAmount ?? new Prisma.Decimal(0),
      credited = invoices._sum.creditedAmount ?? new Prisma.Decimal(0);
    return {
      customers,
      openQuotations: quotes,
      invoiced: total,
      received: generalPayments._sum.amount ?? 0,
      projectReceived: projectPayments._sum.amount ?? 0,
      credited: credits._sum.amount ?? 0,
      receivable: total.sub(paid).sub(credited),
    };
  }
  quotations(org: string, q: Record<string, string>) {
    return this.prisma.quotation.findMany({
      where: this.filter(org, q),
      include: { customer: true },
      orderBy: { createdAt: 'desc' },
    });
  }
  async nextQuotationNumber(org: string) {
    const quotations = await this.prisma.quotation.findMany({
      where: { organizationId: org },
      select: { number: true },
    });
    const last = quotations.reduce((highest, quotation) => {
      const match = /^QUO-(\d+)$/i.exec(quotation.number);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    return { number: `QUO-${String(last + 1).padStart(5, '0')}` };
  }
  private async nextInvoiceNumber(org: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { organizationId: org },
      select: { number: true },
    });
    const last = invoices.reduce((highest, invoice) => {
      const match = /^INV-(\d+)$/i.exec(invoice.number);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    return `INV-${String(last + 1).padStart(5, '0')}`;
  }
  async createQuotation(org: string, d: CreateQuotationDto) {
    await assertBranch(this.prisma, org, d.branchId);
    if (!d.items.length) throw new BadRequestException('At least one line item is required');
    const customer = await this.prisma.customer.findFirst({
      where: { id: d.customerId, organizationId: org, isActive: true },
    });
    if (!customer) throw new BadRequestException('Customer not found');
    if (new Date(d.expiryDate) < new Date(d.issueDate))
      throw new BadRequestException('Expiry date cannot be before issue date');
    const currency =
      d.currency?.toUpperCase() ??
      (
        await this.prisma.organization.findUniqueOrThrow({
          where: { id: org },
          select: { baseCurrency: true },
        })
      ).baseCurrency;
    const { number: _number, sendEmail, ...quotationData } = d;
    void _number;
    const number = (await this.nextQuotationNumber(org)).number;
    const items = await this.taxSnapshots(org, d.items);
    const quotation = await this.prisma.quotation.create({
      data: {
        ...quotationData,
        status: sendEmail ? 'DRAFT' : quotationData.status,
        number,
        currency,
        organizationId: org,
        issueDate: new Date(d.issueDate),
        expiryDate: new Date(d.expiryDate),
        items: items as unknown as Prisma.InputJsonValue,
        ...this.totals(items),
      },
      include: { customer: true },
    });
    if (!sendEmail) return quotation;
    try {
      await this.sendQuotation(org, quotation.id);
      return { ...quotation, status: 'SENT', emailSent: true as const };
    } catch (error) {
      return {
        ...quotation,
        emailSent: false as const,
        emailError: error instanceof Error ? error.message : 'Email delivery failed',
      };
    }
  }
  async updateQuotation(org: string, id: string, d: CreateQuotationDto) {
    const row = await this.prisma.quotation.findFirst({ where: { id, organizationId: org } });
    if (!row) throw new NotFoundException('Quotation not found');
    if (row.status === 'CONVERTED')
      throw new BadRequestException('Converted quotation cannot be edited');
    const { number: _number, sendEmail: _sendEmail, ...quotationData } = d;
    void _number;
    void _sendEmail;
    const items = await this.taxSnapshots(org, d.items);
    return this.prisma.quotation.update({
      where: { id },
      data: {
        ...quotationData,
        number: row.number,
        issueDate: new Date(d.issueDate),
        expiryDate: new Date(d.expiryDate),
        items: items as unknown as Prisma.InputJsonValue,
        ...this.totals(items),
      },
      include: { customer: true },
    });
  }
  async quotationStatus(org: string, id: string, status: string) {
    const allowed = Object.values(SalesDocumentStatus);
    if (!allowed.includes(status as SalesDocumentStatus))
      throw new BadRequestException('Invalid status');
    const row = await this.prisma.quotation.findFirst({ where: { id, organizationId: org } });
    if (!row) throw new NotFoundException('Quotation not found');
    return this.prisma.quotation.update({
      where: { id },
      data: { status: status as SalesDocumentStatus },
    });
  }
  async sendQuotation(org: string, id: string) {
    const quotation = await this.prisma.quotation.findFirst({
      where: { id, organizationId: org },
      include: { customer: true, organization: true },
    });
    if (!quotation) throw new NotFoundException('Quotation not found');
    if (!quotation.customer.email)
      throw new BadRequestException('This customer does not have an email address');
    if (['CONVERTED', 'VOID', 'DECLINED', 'EXPIRED'].includes(quotation.status))
      throw new BadRequestException('This quotation cannot be sent');
    const items = quotation.items as Array<{
      name: string;
      description: string;
      quantity: number;
      unitPrice: number;
      taxRate?: number;
      taxName?: string;
      taxAmount?: number;
    }>;
    const money = new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency: quotation.currency,
    });
    const rows = items
      .map((item) => {
        const amount = Number(item.quantity) * Number(item.unitPrice);
        const tax = Number(item.taxAmount ?? amount * ((item.taxRate ?? 0) / 100));
        const total = amount + tax;
        return `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.description)}</td><td align="center">${Number(item.quantity)}</td><td align="right">${money.format(Number(item.unitPrice))}</td><td>${escapeHtml(item.taxName ?? 'Tax')} (${Number(item.taxRate ?? 0)}%)</td><td align="right">${money.format(tax)}</td><td align="right">${money.format(total)}</td></tr>`;
      })
      .join('');
    await this.mail?.send({
      to: quotation.customer.email,
      subject: `Quotation ${quotation.number} from ${quotation.organization.name}`,
      html: `<main style="max-width:680px;margin:auto;padding:32px;font-family:Arial,sans-serif;color:#20242c;border-top:8px solid #ff8500"><h1>Quotation</h1><p>${escapeHtml(quotation.organization.name)}</p><p><strong>Quotation no.</strong> ${escapeHtml(quotation.number)}<br><strong>Date:</strong> ${quotation.issueDate.toLocaleDateString('en-NG')}<br><strong>Valid until:</strong> ${quotation.expiryDate.toLocaleDateString('en-NG')}</p><p><strong>Prepared for:</strong> ${escapeHtml(quotation.customer.displayName)}</p><table width="100%" cellspacing="0" cellpadding="10" style="border-collapse:collapse"><thead><tr><th align="left">Item</th><th align="left">Details</th><th>Qty</th><th align="right">Rate</th><th>Tax</th><th align="right">Tax amount</th><th align="right">Amount</th></tr></thead><tbody>${rows}</tbody></table><p style="text-align:right">Subtotal: ${money.format(Number(quotation.subtotal))}<br>Tax: ${money.format(Number(quotation.taxTotal))}</p><p style="text-align:right;font-size:18px"><strong>Total: ${money.format(Number(quotation.total))}</strong></p>${quotation.notes ? `<section><strong>Terms &amp; Conditions</strong><p>${escapeHtml(quotation.notes).replace(/\n/g, '<br>')}</p></section>` : ''}</main>`,
    });
    if (quotation.status === 'DRAFT')
      await this.prisma.quotation.update({ where: { id }, data: { status: 'SENT' } });
    return { sent: true as const };
  }
  async convertQuotation(org: string, id: string) {
    const quote = await this.prisma.quotation.findFirst({
      where: { id, organizationId: org },
      include: { customer: true },
    });
    if (!quote) throw new NotFoundException('Quotation not found');
    if (quote.status === 'CONVERTED' || quote.status === 'VOID')
      throw new BadRequestException('Quotation cannot be converted');
    const items = quote.items as unknown as Array<{
      name?: string;
      description: string;
      quantity: number;
      unitPrice: number;
      taxRate: number;
      taxRateId?: string | null;
      taxRateVersion?: number | null;
      taxName?: string;
      taxAmount?: number;
    }>;
    const invoiceNumber = await this.nextInvoiceNumber(org);
    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.create({
        data: {
          organizationId: org,
          branchId: quote.branchId,
          customerId: quote.customerId,
          number: invoiceNumber,
          status: 'DRAFT',
          currency: quote.currency,
          issueDate: new Date(),
          dueDate: addPaymentTermDays(new Date(), quote.customer.paymentTermsDays),
          paymentTerms: paymentTermLabel(quote.customer.paymentTermsDays),
          paymentTermsDays: quote.customer.paymentTermsDays,
          subtotal: quote.subtotal,
          taxTotal: quote.taxTotal,
          total: quote.total,
          notes: quote.notes,
          items: {
            create: items.map((x) => {
              const base = new Prisma.Decimal(x.quantity).mul(x.unitPrice);
              return {
                ...x,
                name: x.name || x.description,
                taxRateId: x.taxRateId ?? null,
                taxName: x.taxName ?? (x.taxRate > 0 ? 'Custom tax' : 'No tax'),
                taxAmount: new Prisma.Decimal(x.taxAmount ?? base.mul(x.taxRate ?? 0).div(100).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)),
                lineTotal: base.add(new Prisma.Decimal(x.taxAmount ?? base.mul(x.taxRate ?? 0).div(100).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP))),
              };
            }),
          },
        },
        include: { customer: true, items: true },
      });
      await tx.quotation.update({
        where: { id },
        data: { status: 'CONVERTED', convertedInvoiceId: invoice.id },
      });
      return invoice;
    });
  }
  payments(org: string, q: Record<string, string>) {
    return this.prisma.paymentReceived.findMany({
      where: {
        organizationId: org,
        ...(q.search
          ? {
              OR: [
                { reference: { contains: q.search, mode: 'insensitive' } },
                { customer: { displayName: { contains: q.search, mode: 'insensitive' } } },
                { invoice: { number: { contains: q.search, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: {
        customer: true,
        invoice: { include: { project: { select: { id: true, code: true, name: true } } } },
      },
      orderBy: { paymentDate: 'desc' },
    });
  }
  async recordPayment(org: string, d: PaymentDto) {
    await assertBranch(this.prisma, org, d.branchId);
    return this.prisma.$transaction(async (tx) => {
      let inv = await tx.invoice.findFirst({
        where: { id: d.invoiceId, organizationId: org, status: { notIn: ['VOID', 'DRAFT'] } },
      });
      if (!inv) throw new NotFoundException('Invoice not found');
      await lockCustomerCredit(tx, org, inv.customerId);
      inv = await tx.invoice.findFirst({
        where: { id: d.invoiceId, organizationId: org, status: { notIn: ['VOID', 'DRAFT'] } },
      });
      if (!inv) throw new NotFoundException('Invoice not found');
      const outstanding = inv.total.sub(inv.paidAmount).sub(inv.creditedAmount),
        amount = new Prisma.Decimal(d.amount);
      if (amount.gt(outstanding)) throw new BadRequestException('Payment exceeds invoice balance');
      const paid = inv.paidAmount.add(amount);
      const balanceUpdate = await tx.invoice.updateMany({
        where: {
          id: inv.id,
          organizationId: org,
          paidAmount: inv.paidAmount,
          creditedAmount: inv.creditedAmount,
          total: inv.total,
          status: { notIn: ['VOID', 'DRAFT'] },
        },
        data: {
          paidAmount: { increment: amount },
          status: paid.add(inv.creditedAmount).gte(inv.total) ? 'PAID' : 'PARTIALLY_PAID',
        },
      });
      if (balanceUpdate.count !== 1)
        throw new ConflictException('Invoice balance changed. Refresh the invoice and try again.');
      await postAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-INVOICE-${inv.id}`,
        journalDate: inv.issueDate,
        description: `Invoice ${inv.number}`,
        lines: [
          { accountCode: '1100', debit: inv.total, credit: 0, memo: 'Accounts receivable' },
          {
            accountCode: '4000',
            debit: 0,
            credit: inv.total.sub(inv.taxTotal),
            memo: 'Sales revenue',
          },
          { accountCode: '2100', debit: 0, credit: inv.taxTotal, memo: 'Tax payable' },
        ],
      });
      const payment = await tx.paymentReceived.create({
        data: {
          ...d,
          organizationId: org,
          branchId: d.branchId ?? inv.branchId,
          projectId: inv.projectId,
          customerId: inv.customerId,
          currency: inv.currency,
          paymentDate: new Date(d.paymentDate),
          amount,
        },
      });
      await postAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-RECEIPT-${payment.id}`,
        journalDate: payment.paymentDate,
        description: `Customer receipt ${payment.reference}`,
        lines: [
          { accountCode: '1000', debit: amount, credit: 0, memo: payment.method },
          { accountCode: '1100', debit: 0, credit: amount, memo: 'Accounts receivable' },
        ],
      });
      return payment;
    });
  }
  async reversePayment(org: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const initial = await tx.paymentReceived.findFirst({
        where: { id, organizationId: org },
        include: { invoice: { select: { customerId: true } } },
      });
      if (!initial) throw new NotFoundException('Payment not found');
      await lockCustomerCredit(tx, org, initial.invoice.customerId);
      const p = await tx.paymentReceived.findFirst({ where: { id, organizationId: org } });
      if (!p) throw new NotFoundException('Payment not found');
      await reverseAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-RECEIPT-${p.id}`,
        reversalNumber: `AUTO-REV-RECEIPT-${p.id}`,
        journalDate: new Date(),
        description: `Reverse customer receipt ${p.reference}`,
      });
      await tx.paymentReceived.delete({ where: { id } });
      const inv = await tx.invoice.findFirst({ where: { id: p.invoiceId, organizationId: org } });
      if (!inv) throw new NotFoundException('Invoice not found');
      const paid = inv.paidAmount.sub(p.amount);
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          paidAmount: paid,
          status: paid.add(inv.creditedAmount).gte(inv.total)
            ? 'PAID'
            : paid.gt(0) || inv.creditedAmount.gt(0)
              ? 'PARTIALLY_PAID'
              : 'SENT',
        },
      });
      return { reversed: true };
    });
  }
  creditNotes(org: string, q: Record<string, string>) {
    return this.prisma.creditNote.findMany({
      where: {
        organizationId: org,
        ...(q.search
          ? {
              OR: [
                { number: { contains: q.search, mode: 'insensitive' } },
                { customer: { displayName: { contains: q.search, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: { customer: true, invoice: true },
      orderBy: { issueDate: 'desc' },
    });
  }
  async createCreditNote(org: string, d: CreditNoteDto) {
    await assertBranch(this.prisma, org, d.branchId);
    return this.prisma.$transaction(async (tx) => {
      let inv = await tx.invoice.findFirst({
        where: { id: d.invoiceId, organizationId: org, status: { not: 'VOID' } },
      });
      if (!inv) throw new NotFoundException('Invoice not found');
      await lockCustomerCredit(tx, org, inv.customerId);
      inv = await tx.invoice.findFirst({
        where: { id: d.invoiceId, organizationId: org, status: { not: 'VOID' } },
      });
      if (!inv) throw new NotFoundException('Invoice not found');
      const amount = new Prisma.Decimal(d.amount),
        outstanding = inv.total.sub(inv.paidAmount).sub(inv.creditedAmount);
      if (amount.gt(outstanding)) throw new BadRequestException('Credit exceeds invoice balance');
      const note = await tx.creditNote.create({
        data: {
          ...d,
          organizationId: org,
          branchId: d.branchId ?? inv.branchId,
          customerId: inv.customerId,
          currency: inv.currency,
          issueDate: new Date(d.issueDate),
          amount,
        },
      });
      await postAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-CREDIT-${note.id}`,
        journalDate: note.issueDate,
        description: `Credit note ${note.number}`,
        lines: [
          {
            accountCode: '4000',
            debit: amount.sub(inv.total.isZero() ? 0 : amount.mul(inv.taxTotal).div(inv.total)),
            credit: 0,
            memo: 'Sales return',
          },
          {
            accountCode: '2100',
            debit: inv.total.isZero() ? 0 : amount.mul(inv.taxTotal).div(inv.total),
            credit: 0,
            memo: 'Tax adjustment',
          },
          { accountCode: '1100', debit: 0, credit: amount, memo: 'Accounts receivable' },
        ],
      });
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          creditedAmount: { increment: amount },
          status: inv.paidAmount.add(inv.creditedAmount).add(amount).gte(inv.total)
            ? 'PAID'
            : 'PARTIALLY_PAID',
        },
      });
      return note;
    });
  }
  async voidCredit(org: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const initial = await tx.creditNote.findFirst({
        where: { id, organizationId: org, isVoid: false },
        include: { invoice: { select: { customerId: true } } },
      });
      if (!initial) throw new NotFoundException('Credit note not found');
      await lockCustomerCredit(tx, org, initial.invoice.customerId);
      const note = await tx.creditNote.findFirst({
        where: { id, organizationId: org, isVoid: false },
      });
      if (!note) throw new NotFoundException('Credit note not found');
      await tx.creditNote.update({ where: { id }, data: { isVoid: true } });
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: note.invoiceId } });
      await reverseAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-CREDIT-${note.id}`,
        reversalNumber: `AUTO-REV-CREDIT-${note.id}`,
        journalDate: new Date(),
        description: `Reverse credit note ${note.number}`,
      });
      const creditedAmount = invoice.creditedAmount.sub(note.amount);
      await tx.invoice.update({
        where: { id: note.invoiceId },
        data: {
          creditedAmount,
          status: invoice.paidAmount.add(creditedAmount).gte(invoice.total)
            ? 'PAID'
            : invoice.paidAmount.gt(0) || creditedAmount.gt(0)
              ? 'PARTIALLY_PAID'
              : 'SENT',
        },
      });
      return { voided: true };
    });
  }
  receivables(org: string, q: Record<string, string>) {
    const dueDate = this.dueDateFilter(q.duePeriod);
    return this.prisma.invoice.findMany({
      where: {
        organizationId: org,
        status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] },
        ...dueDate,
        ...(q.search
          ? {
              OR: [
                { number: { contains: q.search, mode: 'insensitive' as const } },
                { customer: { displayName: { contains: q.search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      include: { customer: true },
      orderBy: { dueDate: 'asc' },
    });
  }
  private dueDateFilter(period?: string) {
    if (!period) return {};
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const after = (days: number) => {
      const date = new Date(today);
      date.setUTCDate(date.getUTCDate() + days);
      return date;
    };
    if (period === 'OVERDUE') return { dueDate: { lt: today } };
    if (period === 'DUE_7') return { dueDate: { gte: today, lte: after(7) } };
    if (period === 'DUE_8_30') return { dueDate: { gt: after(7), lte: after(30) } };
    if (period === 'DUE_30_PLUS') return { dueDate: { gt: after(30) } };
    return {};
  }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (character) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]!,
  );
}
