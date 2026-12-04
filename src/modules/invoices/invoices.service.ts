import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.ts';
import { CreateInvoiceDto } from './dto/create-invoice.dto.ts';
import { WorkflowService } from '../workflow/workflow.service.ts';
import { MailService } from '../mail/mail.service.ts';
import { assertBranch } from '../../common/branch-scope.ts';
import { assertMakerChecker } from '../../common/approval-separation.ts';
import {
  postAutomaticJournal,
  reverseAutomaticJournal,
} from '../../common/automatic-accounting.ts';
import {
  customerCreditExposure,
  lockCustomerCredit,
  requireCreditOverride,
} from '../customers/customer-credit.ts';
import {
  addPaymentTermDays,
  calendarDaysBetween,
  invoicePaymentTermDays,
  paymentTermLabel,
} from '../../common/payment-terms.ts';
import { matchesTaxJurisdiction, taxRateVersionAt } from '../operations/tax-rate.utils.ts';

export class InvoiceDeliveryException extends ServiceUnavailableException {
  constructor() {
    super(
      'Invoice was saved, but email delivery failed. Verify email configuration and retry sending.',
    );
  }
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  private withOrganizationLogo<T extends { organization: { onboardingData?: unknown } }>(
    invoice: T,
  ) {
    const root = this.asObject(invoice.organization.onboardingData);
    const admin = this.asObject(root.admin);
    const profile = this.asObject(admin.profile);
    const organization = { ...invoice.organization };
    delete organization.onboardingData;
    return {
      ...invoice,
      organization: {
        ...organization,
        logoUrl: typeof profile.logoUrl === 'string' ? profile.logoUrl : undefined,
      },
    };
  }

  private asObject(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly workflows?: WorkflowService,
    private readonly mail?: MailService,
  ) {}
  async list(organizationId: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { organizationId },
      include: {
        customer: true,
        project: { select: { id: true, code: true, name: true } },
        items: true,
        payments: { orderBy: { paymentDate: 'desc' } },
        organization: { select: { name: true, countryCode: true, onboardingData: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return invoices.map((invoice) => this.withOrganizationLogo(invoice));
  }
  projects(organizationId: string) {
    return this.prisma.project.findMany({
      where: { organizationId, status: { not: 'CANCELLED' } },
      select: { id: true, code: true, name: true },
      orderBy: { name: 'asc' },
    });
  }
  async nextNumber(organizationId: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { organizationId },
      select: { number: true },
    });
    const last = invoices.reduce((highest, invoice) => {
      const match = /^INV-(\d+)$/i.exec(invoice.number);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    return { number: `INV-${String(last + 1).padStart(5, '0')}` };
  }
  async get(organizationId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, organizationId },
      include: {
        customer: true,
        project: { select: { id: true, code: true, name: true } },
        items: true,
        organization: { select: { name: true, countryCode: true, onboardingData: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return this.withOrganizationLogo(invoice);
  }
  async create(
    organizationId: string,
    actor: { id: string; role: string; permissions?: string[] },
    dto: CreateInvoiceDto,
  ) {
    await assertBranch(this.prisma, organizationId, dto.branchId);
    const customer = await this.prisma.customer.findFirst({
      where: { id: dto.customerId, organizationId, isActive: true },
    });
    if (!customer) throw new BadRequestException('Customer does not belong to this organization');
    const sendEmail = dto.sendEmail === true;
    if (sendEmail && !customer.email)
      throw new BadRequestException('This customer does not have an email address');
    if (
      dto.projectId &&
      !(await this.prisma.project.findFirst({ where: { id: dto.projectId, organizationId } }))
    )
      throw new BadRequestException('Project does not belong to this organization');
    const hasPaymentTerms = dto.paymentTerms !== undefined || dto.paymentTermsDays !== undefined;
    if (hasPaymentTerms && (dto.paymentTerms === undefined || dto.paymentTermsDays === undefined))
      throw new BadRequestException('Payment term label and due days must be provided together');
    const paymentTerms = hasPaymentTerms ? dto.paymentTerms!.trim() : undefined;
    const paymentTermsDays = hasPaymentTerms
      ? dto.paymentTermsDays!
      : dto.dueDate
        ? calendarDaysBetween(dto.issueDate, dto.dueDate)
        : customer.paymentTermsDays;
    if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 3650)
      throw new BadRequestException('Payment terms must be between 0 and 3650 calendar days');
    if (hasPaymentTerms && !paymentTerms)
      throw new BadRequestException('Payment terms cannot be empty');
    const presetDays = paymentTerms ? invoicePaymentTermDays(paymentTerms) : undefined;
    if (presetDays !== undefined && presetDays !== paymentTermsDays)
      throw new BadRequestException('The selected payment term does not match its due period');
    const expectedDueDate = addPaymentTermDays(dto.issueDate, paymentTermsDays);
    if (
      dto.dueDate &&
      dto.dueDate.slice(0, 10) !== expectedDueDate.toISOString().slice(0, 10) &&
      hasPaymentTerms
    )
      throw new BadRequestException('Due date must match the selected payment terms');
    const dueDate = dto.dueDate && !hasPaymentTerms ? new Date(dto.dueDate) : expectedDueDate;
    const savedPaymentTerms = paymentTerms ?? paymentTermLabel(paymentTermsDays);
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { baseCurrency: true, countryCode: true, taxJurisdiction: true },
    });
    const taxRateIds = [
      ...new Set(dto.items.flatMap((item) => (item.taxRateId ? [item.taxRateId] : []))),
    ];
    const configuredRates = taxRateIds.length
      ? await this.prisma.taxRate.findMany({
          where: { organizationId, id: { in: taxRateIds } },
          include: { revisions: true },
        })
      : [];
    const configuredRateById = new Map(configuredRates.map((rate) => [rate.id, rate]));
    const items = dto.items.map((item) => {
      const configured = item.taxRateId ? configuredRateById.get(item.taxRateId) : undefined;
      if (item.taxRateId && !configured)
        throw new BadRequestException('Selected tax rate does not belong to this organization');
      const snapshot = configured
        ? taxRateVersionAt(configured, configured.revisions, dto.issueDate)
        : undefined;
      if (configured && (!snapshot || !snapshot.isActive))
        throw new BadRequestException('Selected tax rate is not active on the invoice issue date');
      if (
        snapshot &&
        !matchesTaxJurisdiction(snapshot, organization.countryCode, organization.taxJurisdiction)
      )
        throw new BadRequestException(
          'Selected tax rate does not apply to the company country or tax jurisdiction',
        );
      if (
        item.taxRateId &&
        item.taxRateVersion !== undefined &&
        snapshot?.version !== item.taxRateVersion
      )
        throw new BadRequestException(
          'Selected tax rate version is not effective on the invoice issue date. Refresh the tax selection and try again.',
        );
      const taxRate = snapshot?.rate ?? new Prisma.Decimal(item.taxRate ?? 0);
      const base = new Prisma.Decimal(item.quantity)
        .mul(item.unitPrice)
        .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      const taxAmount = base.mul(taxRate).div(100).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      return {
        ...item,
        taxRateId: configured?.id ?? null,
        taxRateVersion: snapshot?.version ?? item.taxRateVersion ?? null,
        taxRate,
        taxName:
          snapshot?.name || item.taxName?.trim() || (taxRate.gt(0) ? 'Custom tax' : 'No tax'),
        taxAmount,
        lineTotal: base,
      };
    });
    const subtotal = items.reduce((sum, item) => sum.add(item.lineTotal), new Prisma.Decimal(0));
    const taxTotal = items.reduce((sum, item) => sum.add(item.taxAmount), new Prisma.Decimal(0));
    const shippingAmount = new Prisma.Decimal(dto.shippingAmount ?? 0);
    const number = (await this.nextNumber(organizationId)).number;
    const baseCurrency = organization.baseCurrency;
    const currency = dto.currency?.toUpperCase() ?? baseCurrency;
    if (dto.projectId && currency !== baseCurrency)
      throw new BadRequestException(
        'Project invoices must use the organization base currency for variance reporting',
      );
    if (sendEmail && currency !== baseCurrency)
      throw new BadRequestException(
        `Credit sales must use the organization base currency (${baseCurrency}) so customer limits can be checked accurately.`,
      );
    const invoice = await this.prisma.$transaction(async (tx) => {
      const created = await tx.invoice.create({
        data: {
          organizationId,
          branchId: dto.branchId ?? customer.branchId,
          customerId: dto.customerId,
          createdById: actor.id,
          projectId: dto.projectId,
          number,
          status: 'DRAFT',
          currency,
          issueDate: new Date(dto.issueDate),
          dueDate,
          paymentTerms: savedPaymentTerms,
          paymentTermsDays,
          notes: dto.notes,
          shippingAddress: dto.shippingAddress,
          shippingAmount,
          subtotal,
          taxTotal,
          total: subtotal.add(taxTotal).add(shippingAmount),
          items: { create: items },
        },
        include: {
          customer: true,
          items: true,
          organization: { select: { name: true, countryCode: true } },
        },
      });
      if (!['DRAFT', 'VOID'].includes(created.status))
        await postAutomaticJournal(tx, {
          organizationId,
          number: `AUTO-INVOICE-${created.id}`,
          journalDate: created.issueDate,
          description: `Invoice ${created.number}`,
          lines: [
            { accountCode: '1100', debit: created.total, credit: 0, memo: 'Accounts receivable' },
            {
              accountCode: '4000',
              debit: 0,
              credit: created.total.sub(created.taxTotal),
              memo: 'Sales revenue',
            },
            { accountCode: '2100', debit: 0, credit: created.taxTotal, memo: 'Tax payable' },
          ],
        });
      return created;
    });
    await this.workflows?.executeEvent(organizationId, 'INVOICE_CREATED', {
      entityType: 'INVOICE',
      entityId: invoice.id,
      reference: invoice.number,
      title: `Approve invoice ${invoice.number}`,
      amount: Number(invoice.total),
    });
    if (sendEmail) {
      try {
        await this.send(organizationId, invoice.id, actor, dto);
        return { ...invoice, status: 'SENT', emailSent: true };
      } catch (error) {
        if (!(error instanceof InvoiceDeliveryException)) throw error;
        return {
          ...invoice,
          status: 'SENT',
          emailSent: false,
          emailError: error.message,
        };
      }
    }
    return invoice;
  }
  async void(
    organizationId: string,
    id: string,
    actor: { id: string; role: string },
    reason: string,
  ) {
    const explanation = typeof reason === 'string' ? reason.trim() : '';
    if (!explanation) throw new BadRequestException('A reason is required to void an invoice');
    return this.prisma.$transaction(async (tx) => {
      const initial = await tx.invoice.findFirst({
        where: { id, organizationId },
        select: { customerId: true },
      });
      if (!initial) throw new NotFoundException('Invoice not found');
      await lockCustomerCredit(tx, organizationId, initial.customerId);
      const invoice = await tx.invoice.findFirst({
        where: { id, organizationId },
        include: {
          payments: { select: { id: true } },
          creditNotes: { where: { isVoid: false }, select: { id: true } },
        },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.status === 'VOID') throw new BadRequestException('Invoice is already void');
      if (invoice.status === 'PAID' || invoice.paidAmount.gt(0) || invoice.payments.length)
        throw new BadRequestException('Reverse or refund all payments before voiding this invoice');
      if (invoice.creditedAmount.gt(0) || invoice.creditNotes.length)
        throw new BadRequestException('Void active credit notes before voiding this invoice');
      if (!['DRAFT', 'SENT', 'OVERDUE'].includes(invoice.status))
        throw new BadRequestException('This invoice cannot be voided in its current status');
      if (invoice.status !== 'DRAFT') {
        const journalNumber = `AUTO-INVOICE-${invoice.id}`;
        const reversalNumber = `AUTO-REV-INVOICE-${invoice.id}`;
        const journal = await tx.journal.findFirst({
          where: { organizationId, number: journalNumber },
        });
        if (!journal)
          throw new BadRequestException(
            'The invoice accounting entry is missing; contact an administrator before voiding it',
          );
        if (journal.status === 'POSTED') {
          const reversal = await reverseAutomaticJournal(tx, {
            organizationId,
            number: journalNumber,
            reversalNumber,
            journalDate: new Date(),
            description: `Void invoice ${invoice.number}: ${explanation}`,
          });
          if (!reversal || reversal.reversedJournalId !== journal.id)
            throw new BadRequestException(
              'The invoice accounting entry could not be reversed; contact an administrator',
            );
          await tx.journal.updateMany({
            where: { id: journal.id, status: 'POSTED' },
            data: { status: 'REVERSED' },
          });
        } else if (journal.status === 'REVERSED') {
          const reversal = await tx.journal.findFirst({
            where: { organizationId, reversedJournalId: journal.id, status: 'POSTED' },
          });
          if (!reversal)
            throw new BadRequestException(
              'The invoice accounting entry is marked reversed without a reversal record; contact an administrator',
            );
        } else {
          throw new BadRequestException(
            'The invoice accounting entry is not posted; contact an administrator before voiding it',
          );
        }
      }
      const updated = await tx.invoice.update({ where: { id }, data: { status: 'VOID' } });
      await tx.auditLog.create({
        data: {
          organizationId,
          actorId: actor.id,
          action: 'INVOICE_VOIDED',
          entityType: 'Invoice',
          entityId: id,
          metadata: { number: invoice.number, reason: explanation },
        },
      });
      return { ...updated, voided: true };
    });
  }
  async send(
    organizationId: string,
    id: string,
    actor: { id: string; role: string; permissions?: string[] },
    approval: { creditLimitOverride?: boolean; creditLimitOverrideReason?: string } = {},
  ) {
    let invoice = await this.prisma.invoice.findFirst({
      where: { id, organizationId },
      include: { customer: true, items: true, organization: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status === 'VOID') throw new BadRequestException('A void invoice cannot be sent');
    const customerEmail = invoice.customer.email;
    if (!customerEmail)
      throw new BadRequestException('This customer does not have an email address');
    if (invoice.status === 'DRAFT') {
      invoice = await this.prisma.$transaction(async (tx) => {
        await lockCustomerCredit(tx, organizationId, invoice!.customerId);
        const current = await tx.invoice.findFirst({
          where: { id, organizationId },
          include: { customer: true, items: true, organization: true },
        });
        if (!current) throw new NotFoundException('Invoice not found');
        if (current.status === 'VOID')
          throw new BadRequestException('A void invoice cannot be sent');
        if (current.status !== 'DRAFT') return current;
        const baseCurrency = (
          await tx.organization.findUniqueOrThrow({
            where: { id: organizationId },
            select: { baseCurrency: true },
          })
        ).baseCurrency;
        if (current.currency !== baseCurrency)
          throw new BadRequestException(
            `Credit sales must use the organization base currency (${baseCurrency}) so customer limits can be checked accurately.`,
          );
        const exposure = await customerCreditExposure(tx, organizationId, current.customerId);
        const invoiceBalance = Prisma.Decimal.max(
          new Prisma.Decimal(0),
          current.total.sub(current.paidAmount).sub(current.creditedAmount),
        );
        if (exposure.add(invoiceBalance).gt(current.customer.creditLimit)) {
          requireCreditOverride(
            actor,
            approval.creditLimitOverride,
            approval.creditLimitOverrideReason,
          );
          await assertMakerChecker(
            tx,
            organizationId,
            'CREDIT_OVERRIDE',
            current.createdById,
            actor.id,
          );
          await tx.customerCreditOverrideApproval.create({
            data: {
              organizationId,
              customerId: current.customerId,
              requestedById: current.createdById,
              approverId: actor.id,
              targetType: 'INVOICE',
              targetId: current.id,
              creditLimit: current.customer.creditLimit,
              existingExposure: exposure,
              requestedAmount: invoiceBalance,
              reason: approval.creditLimitOverrideReason!.trim(),
            },
          });
        }
        const sent = await tx.invoice.update({ where: { id }, data: { status: 'SENT' } });
        await postAutomaticJournal(tx, {
          organizationId,
          number: `AUTO-INVOICE-${sent.id}`,
          journalDate: sent.issueDate,
          description: `Invoice ${sent.number}`,
          lines: [
            { accountCode: '1100', debit: sent.total, credit: 0, memo: 'Accounts receivable' },
            {
              accountCode: '4000',
              debit: 0,
              credit: sent.total.sub(sent.taxTotal),
              memo: 'Sales revenue',
            },
            { accountCode: '2100', debit: 0, credit: sent.taxTotal, memo: 'Tax payable' },
          ],
        });
        return { ...current, ...sent, status: 'SENT' as const };
      });
    }
    if (invoice.status === 'VOID') throw new BadRequestException('A void invoice cannot be sent');
    const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: invoice.currency });
    const organizationRoot = this.asObject(invoice.organization.onboardingData);
    const organizationAdmin = this.asObject(organizationRoot.admin);
    const organizationProfile = this.asObject(organizationAdmin.profile);
    const logoUrl =
      typeof organizationProfile.logoUrl === 'string' ? organizationProfile.logoUrl : '';
    const logoHtml = logoUrl
      ? `<img src="${escapeHtml(logoUrl)}" alt="" style="display:block;max-width:180px;max-height:80px;object-fit:contain;margin-bottom:20px">`
      : '';
    const rows = invoice.items
      .map(
        (item) =>
          `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.description)}</td><td align="center">${item.quantity.toString()}</td><td align="right">${money.format(Number(item.unitPrice))}</td><td>${escapeHtml(item.taxName)} (${Number(item.taxRate)}%)</td><td align="right">${money.format(Number(item.taxAmount))}</td><td align="right">${money.format(Number(item.lineTotal))}</td></tr>`,
      )
      .join('');
    const statementInvoices = await this.prisma.invoice.findMany({
      where: {
        organizationId,
        customerId: invoice.customerId,
        OR: [{ status: { notIn: ['VOID', 'DRAFT'] } }, { id: invoice.id }],
      },
      orderBy: [{ issueDate: 'asc' }, { createdAt: 'asc' }],
    });
    const statementRows = statementInvoices
      .map((entry) => {
        const balance = Prisma.Decimal.max(
          new Prisma.Decimal(0),
          entry.total.sub(entry.paidAmount).sub(entry.creditedAmount),
        );
        const effectiveStatus =
          entry.id === invoice.id && entry.status === 'DRAFT' ? 'SENT' : entry.status;
        const dueDate = entry.dueDate.toISOString().slice(0, 10);
        const today = new Date().toISOString().slice(0, 10);
        const statementStatus =
          balance.greaterThan(0) && dueDate < today ? 'OVERDUE' : effectiveStatus;
        return `<tr><td>${escapeHtml(entry.number)}</td><td>${entry.issueDate.toLocaleDateString('en-NG')}</td><td>${entry.dueDate.toLocaleDateString('en-NG')}</td><td>${escapeHtml(statementStatus)}</td><td align="right">${money.format(Number(entry.total))}</td><td align="right">${money.format(Number(entry.paidAmount))}</td><td align="right">${money.format(Number(entry.creditedAmount))}</td><td align="right">${money.format(Number(balance))}</td></tr>`;
      })
      .join('');
    const outstanding = statementInvoices.reduce(
      (sum, entry) =>
        sum.add(
          Prisma.Decimal.max(
            new Prisma.Decimal(0),
            entry.total.sub(entry.paidAmount).sub(entry.creditedAmount),
          ),
        ),
      new Prisma.Decimal(0),
    );
    const statementPayments = await this.prisma.paymentReceived.findMany({
      where: { organizationId, customerId: invoice.customerId },
      include: { invoice: { select: { number: true } } },
      orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
    });
    const paymentRows = statementPayments
      .map(
        (payment) =>
          `<tr><td>${payment.paymentDate.toLocaleDateString('en-NG')}</td><td>${escapeHtml(payment.reference)}</td><td>${escapeHtml(payment.invoice.number)}</td><td>${escapeHtml(payment.method)}</td><td align="right">${money.format(Number(payment.amount))}</td></tr>`,
      )
      .join('');
    if (!this.mail) {
      this.logger.error(`Invoice email delivery is unavailable for invoice ${invoice.number}`);
      throw new InvoiceDeliveryException();
    }
    try {
      await this.mail.send({
        to: customerEmail,
        subject: `Invoice ${invoice.number} and account statement from ${invoice.organization.name}`,
        html: `<main style="max-width:900px;margin:auto;padding:32px;font-family:Arial,sans-serif;color:#20242c;border-top:8px solid #ff8500">${logoHtml}<h1 style="margin:0">Invoice</h1><p>${escapeHtml(invoice.organization.name)}</p><p><strong>Invoice no.</strong> ${escapeHtml(invoice.number)}<br><strong>Payment terms:</strong> ${escapeHtml(invoice.paymentTerms)}<br><strong>Due date:</strong> ${invoice.dueDate.toLocaleDateString('en-NG')}</p><p><strong>Bill to:</strong> ${escapeHtml(invoice.customer.displayName)}${invoice.shippingAddress ? `<br><strong>Ship to:</strong> ${escapeHtml(invoice.shippingAddress)}` : ''}</p><table width="100%" cellspacing="0" cellpadding="10" style="border-collapse:collapse;background:#fff"><thead style="background:#f3f4f6"><tr><th align="left">Product/service</th><th align="left">Description</th><th>Qty</th><th align="right">Unit price</th><th>Tax</th><th align="right">Tax amount</th><th align="right">Amount</th></tr></thead><tbody>${rows}</tbody></table><p style="text-align:right">Subtotal: ${money.format(Number(invoice.subtotal))}<br>Tax: ${money.format(Number(invoice.taxTotal))}<br>Shipping: ${money.format(Number(invoice.shippingAmount))}</p><p style="text-align:right;font-size:18px"><strong>Total: ${money.format(Number(invoice.total))}</strong></p><p>${escapeHtml(invoice.notes || 'Thank you for your business.')}</p><hr style="margin:32px 0;border:0;border-top:1px solid #ddd"><h2>Customer statement</h2><p>Account activity and outstanding balances for ${escapeHtml(invoice.customer.displayName)}.</p><div style="overflow-x:auto"><table width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse"><thead style="background:#f3f4f6"><tr><th align="left">Invoice</th><th align="left">Date</th><th align="left">Due</th><th align="left">Status</th><th align="right">Total</th><th align="right">Paid</th><th align="right">Credits</th><th align="right">Balance</th></tr></thead><tbody>${statementRows}</tbody></table></div><p style="text-align:right;font-size:18px"><strong>Outstanding balance: ${money.format(Number(outstanding))}</strong></p><h3>Payments received</h3><div style="overflow-x:auto"><table width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse"><thead style="background:#f3f4f6"><tr><th align="left">Date</th><th align="left">Reference</th><th align="left">Invoice number</th><th align="left">Method</th><th align="right">Amount</th></tr></thead><tbody>${paymentRows || '<tr><td colspan="5">No payments recorded.</td></tr>'}</tbody></table></div></main>`,
      });
    } catch (error) {
      this.logger.error(
        `Invoice email delivery failed for invoice ${invoice.number}: ${error instanceof Error ? error.message : 'Unknown mail error'}`,
      );
      throw new InvoiceDeliveryException();
    }

    return { sent: true };
  }
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>'"]/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]!,
  );
}
