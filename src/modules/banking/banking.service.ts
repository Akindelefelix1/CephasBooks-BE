import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { BankTransactionType, Prisma, ReconciliationStatus } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../database/prisma.service.ts';
import { assertBranch } from '../../common/branch-scope.ts';
import {
  postAutomaticJournal,
  reverseAutomaticJournal,
} from '../../common/automatic-accounting.ts';
import {
  CreateBankAccountDto,
  CreateBankTransactionDto,
  CreateBankTransactionsDto,
  CreateTransferDto,
  ImportBankTransactionDto,
  ImportTransactionsDto,
  UpdateBankAccountDto,
  UpdateBankTransactionDto,
} from './dto/banking.dto.ts';

type ImportRow = Pick<
  ImportBankTransactionDto,
  'transactionDate' | 'name' | 'description' | 'reference' | 'type' | 'amount'
>;

function parseLegacyImportCsv(csv: string): ImportRow[] {
  if (csv.length > 2 * 1024 * 1024)
    throw new BadRequestException('CSV files must be 2 MB or smaller');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  const text = csv.replace(/^\uFEFF/, '');
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (quoted) quoted = false;
      else if (!field) quoted = true;
      else field += character;
    } else if (character === ',' && !quoted) {
      record.push(field.trim());
      field = '';
    } else if ((character === '\r' || character === '\n') && !quoted) {
      if (character === '\r' && text[index + 1] === '\n') index++;
      record.push(field.trim());
      if (record.some((value) => value !== '')) records.push(record);
      record = [];
      field = '';
    } else field += character;
  }
  if (quoted) throw new BadRequestException('CSV contains an unclosed quoted field');
  record.push(field.trim());
  if (record.some((value) => value !== '')) records.push(record);
  if (records.length < 2)
    throw new BadRequestException('CSV must contain a header and at least one transaction');
  if (records.length - 1 > 1000)
    throw new BadRequestException('Import up to 1000 transactions per file');

  const headers = records[0]!.map((value) => value.toLowerCase());
  if (['date', 'description', 'type', 'amount'].some((name) => !headers.includes(name)))
    throw new BadRequestException('CSV headers must include date, description, type and amount');
  const rows: ImportRow[] = [];
  for (const [index, values] of records.slice(1).entries()) {
    const value = (name: string) => values[headers.indexOf(name)] ?? '';
    const amount = Number(value('amount').replace(/[^0-9.-]/g, ''));
    const transactionDate = value('date');
    const description = value('description');
    const type = value('type').toUpperCase().replace(/\s+/g, '_') as BankTransactionType;
    if (
      !description ||
      description.length > 240 ||
      !Object.values(BankTransactionType).includes(type) ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount >= 1e15 ||
      Number.isNaN(Date.parse(transactionDate))
    )
      throw new BadRequestException(`Invalid CSV row ${index + 2}`);
    rows.push({
      transactionDate,
      name: value('name') || description,
      description,
      reference: value('reference') || undefined,
      type,
      amount,
    });
  }
  return rows;
}

@Injectable()
export class BankingService {
  constructor(private readonly prisma: PrismaService) {}

  private async account(organizationId: string, id: string) {
    const account = await this.prisma.bankAccount.findFirst({ where: { id, organizationId } });
    if (!account) throw new NotFoundException('Bank account not found');
    return account;
  }

  private async recalculateAccount(
    tx: Prisma.TransactionClient,
    organizationId: string,
    accountId: string,
  ) {
    const account = await tx.bankAccount.findFirst({ where: { id: accountId, organizationId } });
    if (!account) throw new NotFoundException('Bank account not found');
    const rows = await tx.bankTransaction.findMany({
      where: { organizationId, bankAccountId: accountId, reversedAt: null },
      orderBy: [{ transactionDate: 'asc' }, { createdAt: 'asc' }],
    });
    let balance = account.openingBalance;
    for (const row of rows) {
      balance = balance.add(row.type === 'MONEY_IN' ? row.amount : row.amount.negated());
      if (!row.balanceAfter.equals(balance))
        await tx.bankTransaction.update({ where: { id: row.id }, data: { balanceAfter: balance } });
    }
    await tx.bankAccount.update({ where: { id: accountId }, data: { currentBalance: balance } });
    return balance;
  }

  private async serializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== 'P2034' ||
          attempt === 2
        )
          throw error;
      }
    }
    throw new BadRequestException('Unable to complete banking operation');
  }

  async summary(organizationId: string) {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { baseCurrency: true },
    });
    const [cash, moneyIn, moneyOut, unreconciled] = await this.prisma.$transaction([
      this.prisma.bankAccount.groupBy({
        by: ['currency'],
        where: { organizationId, isActive: true },
        _sum: { currentBalance: true },
      }),
      this.prisma.bankTransaction.aggregate({
        where: {
          organizationId,
          type: 'MONEY_IN',
          reversedAt: null,
          bankAccount: { currency: organization.baseCurrency },
          transactionDate: { gte: monthStart },
        },
        _sum: { amount: true },
      }),
      this.prisma.bankTransaction.aggregate({
        where: {
          organizationId,
          type: 'MONEY_OUT',
          reversedAt: null,
          bankAccount: { currency: organization.baseCurrency },
          transactionDate: { gte: monthStart },
        },
        _sum: { amount: true },
      }),
      this.prisma.bankTransaction.aggregate({
        where: {
          organizationId,
          reconciliationStatus: 'UNRECONCILED',
          reversedAt: null,
          bankAccount: { currency: organization.baseCurrency },
        },
        _sum: { amount: true },
        _count: true,
      }),
    ]);
    const totalsByCurrency = cash.map((item) => ({
      currency: item.currency,
      amount: item._sum.currentBalance ?? 0,
    }));
    return {
      baseCurrency: organization.baseCurrency,
      totalCash:
        totalsByCurrency.find((item) => item.currency === organization.baseCurrency)?.amount ?? 0,
      totalsByCurrency,
      moneyIn: moneyIn._sum.amount ?? 0,
      moneyOut: moneyOut._sum.amount ?? 0,
      unreconciledCount: unreconciled._count,
      unreconciledAmount: unreconciled._sum.amount ?? 0,
    };
  }

  accounts(organizationId: string, includeArchived = false) {
    return this.prisma.bankAccount.findMany({
      where: { organizationId, ...(includeArchived ? {} : { isActive: true }) },
      include: {
        _count: {
          select: {
            transactions: { where: { reconciliationStatus: 'UNRECONCILED', reversedAt: null } },
          },
        },
      },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
    });
  }

  async createAccount(organizationId: string, dto: CreateBankAccountDto) {
    const name = dto.name.trim();
    const bankName = dto.bankName?.trim() || undefined;
    if (!name) throw new BadRequestException('Account name is required');
    const openingBalance = new Prisma.Decimal(dto.openingBalance);
    const currency =
      dto.currency?.trim().toUpperCase() ||
      (
        await this.prisma.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: { baseCurrency: true },
        })
      ).baseCurrency;
    if (!/^[A-Z]{3}$/.test(currency))
      throw new BadRequestException('Currency must be a three-letter code');
    return this.serializable(async (tx) => {
      const account = await tx.bankAccount.create({
        data: {
          ...dto,
          name,
          bankName,
          currency,
          openingBalance,
          currentBalance: openingBalance,
          organizationId,
        },
      });
      if (!openingBalance.isZero()) {
        const openingAmount = openingBalance.abs();
        await postAutomaticJournal(tx, {
          organizationId,
          number: `AUTO-BANK-OPENING-${account.id}`,
          journalDate: new Date(),
          description: `Opening balance for ${account.name}`,
          lines: [
            {
              accountCode: '1000',
              debit: openingBalance.gt(0) ? openingAmount : 0,
              credit: openingBalance.lt(0) ? openingAmount : 0,
              memo: account.name,
            },
            {
              accountCode: '3900',
              debit: openingBalance.lt(0) ? openingAmount : 0,
              credit: openingBalance.gt(0) ? openingAmount : 0,
              memo: 'Opening balance equity',
            },
          ],
        });
      }
      return account;
    });
  }

  async updateAccount(organizationId: string, id: string, dto: UpdateBankAccountDto) {
    await this.account(organizationId, id);
    return this.prisma.bankAccount.update({ where: { id }, data: dto });
  }

  async deleteAccount(organizationId: string, id: string) {
    const account = await this.account(organizationId, id);
    if (account.isActive) throw new BadRequestException('Archive the account before deleting it');
    const [transactions, payments, expenses] = await this.prisma.$transaction([
      this.prisma.bankTransaction.count({ where: { organizationId, bankAccountId: id } }),
      this.prisma.supplierPayment.count({ where: { organizationId, bankAccountId: id } }),
      this.prisma.expense.count({ where: { organizationId, bankAccountId: id } }),
    ]);
    if (transactions || payments || expenses)
      throw new BadRequestException(
        'This account has financial history and cannot be permanently deleted',
      );
    await this.prisma.bankAccount.delete({ where: { id } });
    return { deleted: true };
  }

  private transactionWhere(
    organizationId: string,
    query: Record<string, string>,
  ): Prisma.BankTransactionWhereInput {
    return {
      organizationId,
      reversedAt: null,
      ...(query.accountId ? { bankAccountId: query.accountId } : {}),
      ...(query.status ? { reconciliationStatus: query.status as ReconciliationStatus } : {}),
      ...(query.type ? { type: query.type as BankTransactionType } : {}),
      ...(query.search
        ? {
            OR: [
              { description: { contains: query.search, mode: 'insensitive' } },
              { reference: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.from || query.to
        ? {
            transactionDate: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {}),
            },
          }
        : {}),
    };
  }

  async transactions(organizationId: string, query: Record<string, string>) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const where = this.transactionWhere(organizationId, query);
    const [data, total] = await this.prisma.$transaction([
      this.prisma.bankTransaction.findMany({
        where,
        include: { bankAccount: { select: { id: true, name: true, currency: true } } },
        orderBy: [{ transactionDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.bankTransaction.count({ where }),
    ]);
    return { data, meta: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  private postUncategorizedBankJournal(
    tx: Prisma.TransactionClient,
    organizationId: string,
    transaction: {
      id: string;
      transactionDate: Date;
      type: BankTransactionType;
      amount: Prisma.Decimal;
      description: string;
    },
  ) {
    const received = transaction.type === 'MONEY_IN';
    return postAutomaticJournal(tx, {
      organizationId,
      number: `AUTO-BANK-${transaction.id}`,
      journalDate: transaction.transactionDate,
      description: transaction.description,
      lines: [
        {
          accountCode: received ? '1000' : '9999',
          debit: transaction.amount,
          credit: 0,
          memo: received ? 'Bank receipt' : 'Uncategorized bank expense',
        },
        {
          accountCode: received ? '9999' : '1000',
          debit: 0,
          credit: transaction.amount,
          memo: received ? 'Uncategorized bank receipt' : 'Bank payment',
        },
      ],
    });
  }

  reversalHistory(organizationId: string) {
    return this.prisma.bankTransaction.findMany({
      where: { organizationId, reversedAt: { not: null } },
      include: {
        bankAccount: { select: { id: true, name: true, currency: true } },
        reversedBy: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
      orderBy: { reversedAt: 'desc' },
      take: 200,
    });
  }

  async createTransaction(organizationId: string, dto: CreateBankTransactionDto) {
    await assertBranch(this.prisma, organizationId, dto.branchId);
    const account = await this.account(organizationId, dto.bankAccountId);
    if (!account.isActive) throw new BadRequestException('Bank account is archived');
    const amount = new Prisma.Decimal(dto.amount);
    return this.serializable(async (tx) => {
      const transaction = await tx.bankTransaction.create({
        data: {
          organizationId,
          branchId: dto.branchId,
          bankAccountId: dto.bankAccountId,
          transactionDate: new Date(dto.transactionDate),
          name: dto.name,
          description: dto.description,
          reference: dto.reference,
          receiptUrl: dto.receiptUrl,
          type: dto.type,
          amount,
          balanceAfter: account.currentBalance,
          notes: dto.notes,
        },
      });
      await this.postUncategorizedBankJournal(tx, organizationId, transaction);
      await this.recalculateAccount(tx, organizationId, account.id);
      return transaction;
    });
  }

  async createTransactions(organizationId: string, dto: CreateBankTransactionsDto) {
    await assertBranch(this.prisma, organizationId, dto.branchId);
    const account = await this.account(organizationId, dto.bankAccountId);
    if (!account.isActive) throw new BadRequestException('Bank account is archived');
    return this.serializable(async (tx) => {
      const created = [];
      for (const row of dto.transactions) {
        const transaction = await tx.bankTransaction.create({
          data: {
            organizationId,
            branchId: dto.branchId,
            bankAccountId: dto.bankAccountId,
            transactionDate: new Date(dto.transactionDate),
            name: row.name,
            description: row.description,
            reference: row.reference,
            receiptUrl: row.receiptUrl,
            type: dto.type,
            amount: new Prisma.Decimal(row.amount),
            balanceAfter: account.currentBalance,
            notes: dto.notes,
          },
        });
        await this.postUncategorizedBankJournal(tx, organizationId, transaction);
        created.push(transaction);
      }
      await this.recalculateAccount(tx, organizationId, dto.bankAccountId);
      return created;
    });
  }

  async updateTransaction(organizationId: string, id: string, dto: UpdateBankTransactionDto) {
    const existing = await this.prisma.bankTransaction.findFirst({
      where: { id, organizationId, reversedAt: null },
    });
    if (!existing) throw new NotFoundException('Bank transaction not found');
    if (existing.transferGroupId)
      throw new BadRequestException('Transfer entries must be reversed instead of edited');
    if (existing.sourceType)
      throw new BadRequestException('Linked transactions must be changed from their source record');
    const automaticPosting = await this.prisma.journal.findFirst({
      where: {
        organizationId,
        number: `AUTO-BANK-${existing.id}`,
        status: 'POSTED',
      },
      select: { id: true },
    });
    if (automaticPosting)
      throw new BadRequestException(
        'Reverse this automatically posted transaction and enter it again to preserve the ledger audit trail',
      );
    return this.serializable(async (tx) => {
      await tx.bankTransaction.update({
        where: { id },
        data: {
          ...dto,
          ...(dto.transactionDate ? { transactionDate: new Date(dto.transactionDate) } : {}),
          ...(dto.amount ? { amount: new Prisma.Decimal(dto.amount) } : {}),
        },
      });
      await this.recalculateAccount(tx, organizationId, existing.bankAccountId);
      return tx.bankTransaction.findUniqueOrThrow({ where: { id } });
    });
  }

  async reverseTransaction(organizationId: string, actorId: string, id: string, reason: string) {
    const normalizedReason = reason.trim();
    if (!normalizedReason) throw new BadRequestException('A reversal reason is required');
    const existing = await this.prisma.bankTransaction.findFirst({
      where: { id, organizationId, reversedAt: null },
    });
    if (!existing) throw new NotFoundException('Bank transaction not found');
    if (existing.sourceType)
      throw new BadRequestException(
        'Reverse this transaction from its originating payment or expense',
      );
    return this.serializable(async (tx) => {
      const reversedAt = new Date();
      if (existing.transferGroupId)
        await tx.bankTransaction.updateMany({
          where: { organizationId, transferGroupId: existing.transferGroupId, reversedAt: null },
          data: { reversedAt, reversedById: actorId, reversalReason: normalizedReason },
        });
      else
        await tx.bankTransaction.update({
          where: { id },
          data: { reversedAt, reversedById: actorId, reversalReason: normalizedReason },
        });
      const accountIds = existing.transferGroupId
        ? (
            await tx.bankTransaction.findMany({
              where: { organizationId, transferGroupId: existing.transferGroupId },
              select: { bankAccountId: true },
              distinct: ['bankAccountId'],
            })
          ).map((x) => x.bankAccountId)
        : [existing.bankAccountId];
      for (const accountId of accountIds)
        await this.recalculateAccount(tx, organizationId, accountId);
      await reverseAutomaticJournal(tx, {
        organizationId,
        number: existing.transferGroupId
          ? `AUTO-BANK-TRANSFER-${existing.transferGroupId}`
          : `AUTO-BANK-${existing.id}`,
        reversalNumber: existing.transferGroupId
          ? `AUTO-REV-BANK-TRANSFER-${existing.transferGroupId}`
          : `AUTO-REV-BANK-${existing.id}`,
        journalDate: reversedAt,
        description: `Reverse bank transaction ${existing.reference || existing.id}: ${normalizedReason}`,
      });
      return { reversed: true, reversedAt };
    });
  }

  async transfer(organizationId: string, dto: CreateTransferDto) {
    if (dto.fromAccountId === dto.toAccountId)
      throw new BadRequestException('Transfer accounts must be different');
    const [from, to] = await Promise.all([
      this.account(organizationId, dto.fromAccountId),
      this.account(organizationId, dto.toAccountId),
    ]);
    if (!from.isActive || !to.isActive)
      throw new BadRequestException('Transfer accounts must be active');
    if (from.currency !== to.currency)
      throw new BadRequestException(
        'Transfers between different currencies require an exchange rate',
      );
    const amount = new Prisma.Decimal(dto.amount),
      transferGroupId = randomUUID(),
      transactionDate = new Date(dto.transactionDate);
    return this.serializable(async (tx) => {
      await tx.bankTransaction.createMany({
        data: [
          {
            organizationId,
            bankAccountId: from.id,
            transactionDate,
            description: `Transfer to ${to.name}`,
            reference: dto.reference,
            type: 'MONEY_OUT',
            amount,
            balanceAfter: from.currentBalance,
            notes: dto.notes,
            transferGroupId,
          },
          {
            organizationId,
            bankAccountId: to.id,
            transactionDate,
            description: `Transfer from ${from.name}`,
            reference: dto.reference,
            type: 'MONEY_IN',
            amount,
            balanceAfter: to.currentBalance,
            notes: dto.notes,
            transferGroupId,
          },
        ],
      });
      await this.recalculateAccount(tx, organizationId, from.id);
      await this.recalculateAccount(tx, organizationId, to.id);
      await postAutomaticJournal(tx, {
        organizationId,
        number: `AUTO-BANK-TRANSFER-${transferGroupId}`,
        journalDate: transactionDate,
        description: `Transfer ${from.name} to ${to.name}`,
        lines: [
          { accountCode: '1000', debit: amount, credit: 0, memo: to.name },
          { accountCode: '1000', debit: 0, credit: amount, memo: from.name },
        ],
      });
      return { transferGroupId };
    });
  }

  async reconcile(organizationId: string, id: string, status: ReconciliationStatus) {
    const row = await this.prisma.bankTransaction.findFirst({ where: { id, organizationId } });
    if (!row) throw new NotFoundException('Bank transaction not found');
    return this.prisma.bankTransaction.update({
      where: { id },
      data: {
        reconciliationStatus: status,
        reconciledAt: status === 'RECONCILED' ? new Date() : null,
      },
    });
  }

  async importTransactions(organizationId: string, dto: ImportTransactionsDto) {
    const account = await this.account(organizationId, dto.bankAccountId);
    if (!account.isActive) throw new BadRequestException('Bank account is archived');
    const hasCsv = typeof dto.csv === 'string';
    const hasTransactions = Array.isArray(dto.transactions);
    if (hasCsv === hasTransactions)
      throw new BadRequestException('Provide either CSV data or mapped transactions');
    const sourceRows = hasCsv ? parseLegacyImportCsv(dto.csv!) : dto.transactions!;
    if (!sourceRows.length) throw new BadRequestException('No transactions were provided');
    if (sourceRows.length > 1000)
      throw new BadRequestException('Import up to 1000 transactions per request');
    const parsed: Array<CreateBankTransactionDto & { importFingerprint: string }> = [];
    const fingerprints = new Set<string>();
    for (const [index, row] of sourceRows.entries()) {
      const description = row.description.trim();
      const type = row.type;
      const amount = Number(row.amount);
      const transactionDate = row.transactionDate.trim();
      if (
        !description ||
        description.length > 240 ||
        !Object.values(BankTransactionType).includes(type) ||
        !Number.isFinite(amount) ||
        amount < 0.01 ||
        amount >= 1e15 ||
        Number.isNaN(Date.parse(transactionDate)) ||
        !row.name.trim() ||
        row.name.length > 160 ||
        (row.reference?.length ?? 0) > 100
      )
        throw new BadRequestException(`Invalid import row ${index + 2}`);
      const fingerprint = createHash('sha256')
        .update(
          [
            dto.bankAccountId,
            transactionDate,
            description,
            row.reference ?? '',
            type,
            amount,
          ].join('|'),
        )
        .digest('hex');
      if (fingerprints.has(fingerprint))
        throw new BadRequestException(`Import contains a duplicate transaction on row ${index + 2}`);
      fingerprints.add(fingerprint);
      parsed.push({
        bankAccountId: dto.bankAccountId,
        transactionDate,
        name: row.name.trim(),
        description,
        reference: row.reference?.trim() || undefined,
        type,
        amount,
        importFingerprint: fingerprint,
      });
    }
    return this.serializable(async (tx) => {
      const duplicates = await tx.bankTransaction.count({
        where: {
          organizationId,
          bankAccountId: dto.bankAccountId,
          importFingerprint: { in: parsed.map((row) => row.importFingerprint) },
        },
      });
      if (duplicates)
        throw new BadRequestException(
          'This statement contains transactions that were already imported',
        );
      for (const row of parsed) {
        const transaction = await tx.bankTransaction.create({
          data: {
            ...row,
            organizationId,
            transactionDate: new Date(row.transactionDate),
            amount: new Prisma.Decimal(row.amount),
            balanceAfter: 0,
          },
        });
        await this.postUncategorizedBankJournal(tx, organizationId, transaction);
      }
      await this.recalculateAccount(tx, organizationId, dto.bankAccountId);
      return { imported: parsed.length };
    });
  }

  async exportTransactions(organizationId: string, query: Record<string, string>) {
    const data = await this.prisma.bankTransaction.findMany({
      where: this.transactionWhere(organizationId, query),
      include: { bankAccount: { select: { name: true } } },
      orderBy: { transactionDate: 'desc' },
    });
    const escape = (value: string | number | Date | Prisma.Decimal | null) => {
      const text =
        value === null ? '' : value instanceof Date ? value.toISOString() : value.toString();
      return `"${text.replace(/"/g, '""')}"`;
    };
    const rows = data.map((x) =>
      [
        x.transactionDate.toISOString().slice(0, 10),
        x.bankAccount.name,
        x.description,
        x.reference,
        x.type,
        x.amount,
        x.balanceAfter,
        x.reconciliationStatus,
      ]
        .map(escape)
        .join(','),
    );
    return {
      filename: `bank-transactions-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: ['Date,Account,Description,Reference,Type,Amount,Balance,Status', ...rows].join('\n'),
    };
  }
}
