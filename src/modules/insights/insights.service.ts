import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InsightReportType, Prisma, SyncStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.ts';
import type { RunSyncDto, SavedReportDto, WorkbookDto } from './dto/insights.dto.ts';

@Injectable()
export class InsightsService {
  constructor(private readonly db: PrismaService) {}

  async reports(org: string, q: Record<string, string>) {
    const dates = this.dates(q);
    const timestamps = this.timestamps(q);
    const [
      organization,
      invoices,
      posSales,
      posReturns,
      expenses,
      bills,
      payments,
      supplierPayments,
      bankAccounts,
      products,
      movements,
      projects,
    ] = await Promise.all([
      this.db.organization.findUniqueOrThrow({
        where: { id: org },
        select: { baseCurrency: true },
      }),
      this.db.invoice.findMany({
        where: {
          organizationId: org,
          status: { in: ['SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
          ...(dates ? { issueDate: dates } : {}),
        },
        select: {
          total: true,
          taxTotal: true,
          paidAmount: true,
          creditedAmount: true,
          status: true,
          issueDate: true,
        },
      }),
      this.db.posSale.aggregate({
        where: {
          organizationId: org,
          status: 'COMPLETED',
          ...(timestamps ? { createdAt: timestamps } : {}),
        },
        _sum: { total: true, taxTotal: true },
      }),
      this.db.posReturn.findMany({
        where: { organizationId: org, ...(timestamps ? { createdAt: timestamps } : {}) },
        select: {
          amount: true,
          productId: true,
          sale: { select: { items: { select: { productId: true, taxRate: true } } } },
        },
      }),
      this.db.expense.findMany({
        where: {
          organizationId: org,
          status: 'APPROVED',
          ...(dates ? { expenseDate: dates } : {}),
        },
        select: { amount: true, taxAmount: true, category: true, expenseDate: true },
      }),
      this.db.bill.findMany({
        where: {
          organizationId: org,
          status: { in: ['APPROVED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
          ...(dates ? { issueDate: dates } : {}),
        },
        select: { total: true, taxTotal: true, paidAmount: true, issueDate: true },
      }),
      this.db.paymentReceived.findMany({
        where: { organizationId: org, ...(dates ? { paymentDate: dates } : {}) },
        select: { amount: true, paymentDate: true },
      }),
      this.db.supplierPayment.findMany({
        where: { organizationId: org, reversedAt: null, ...(dates ? { paymentDate: dates } : {}) },
        select: { amount: true, paymentDate: true },
      }),
      this.db.bankAccount.findMany({
        where: { organizationId: org, isActive: true },
        select: { currentBalance: true },
      }),
      this.db.product.findMany({
        where: { organizationId: org, isActive: true, type: 'PRODUCT' },
        select: { id: true, name: true, costPrice: true },
      }),
      this.db.stockMovement.findMany({
        where: { organizationId: org },
        select: { productId: true, quantity: true, type: true },
      }),
      this.db.project.findMany({
        where: { organizationId: org },
        select: { id: true, status: true, budget: true, openingActualCost: true, revenue: true },
      }),
    ]);
    const projectExpenses = await this.db.expense.groupBy({
      by: ['projectId'],
      where: { organizationId: org, projectId: { not: null }, status: 'APPROVED' },
      _sum: { amount: true, taxAmount: true },
    });
    const projectExpenseTotals = new Map(projectExpenses.map((x) => [
      x.projectId,
      (x._sum.amount ?? new Prisma.Decimal(0)).sub(x._sum.taxAmount ?? new Prisma.Decimal(0)),
    ]));
    const sum = (
      items: Array<{ amount?: Prisma.Decimal; total?: Prisma.Decimal }>,
      key: 'amount' | 'total',
    ) => items.reduce((n, x) => n.add(x[key] ?? 0), new Prisma.Decimal(0));
    const invoiceRevenue = invoices.reduce(
      (n, invoice) => n.add(this.invoiceRevenue(invoice).income),
      new Prisma.Decimal(0),
    );
    const posReturnsTotal = posReturns.reduce(
      (total, returned) => total.add(this.posReturnAmounts(returned).base),
      new Prisma.Decimal(0),
    );
    const revenue = invoiceRevenue
      .add(posSales._sum.total ?? 0)
      .sub(posSales._sum.taxTotal ?? 0)
      .sub(posReturnsTotal);
    const expenseTotal = expenses
      .reduce(
        (n, expense) => n.add(new Prisma.Decimal(expense.amount).sub(expense.taxAmount ?? 0)),
        new Prisma.Decimal(0),
      )
      .add(
        bills.reduce(
          (n, bill) => n.add(new Prisma.Decimal(bill.total).sub(bill.taxTotal ?? 0)),
          new Prisma.Decimal(0),
        ),
      );
    const receivables = invoices.reduce(
      (n, x) => n.add(Prisma.Decimal.max(0, x.total.sub(x.paidAmount).sub(x.creditedAmount))),
      new Prisma.Decimal(0),
    );
    const payables = bills.reduce(
      (n, x) => n.add(Prisma.Decimal.max(0, x.total.sub(x.paidAmount))),
      new Prisma.Decimal(0),
    );
    const cash = bankAccounts.reduce((n, x) => n.add(x.currentBalance), new Prisma.Decimal(0));
    const stock = new Map<string, Prisma.Decimal>();
    for (const m of movements) {
      const sign = ['ISSUE', 'TRANSFER_OUT'].includes(m.type) ? -1 : 1;
      stock.set(
        m.productId,
        (stock.get(m.productId) ?? new Prisma.Decimal(0)).add(m.quantity.mul(sign)),
      );
    }
    const inventoryValue = products.reduce(
      (n, x) => n.add((stock.get(x.id) ?? new Prisma.Decimal(0)).mul(x.costPrice)),
      new Prisma.Decimal(0),
    );
    return {
      currency: organization.baseCurrency,
      range: { from: q.from || null, to: q.to || null },
      metrics: {
        revenue,
        expenses: expenseTotal,
        profit: revenue.sub(expenseTotal),
        receivables,
        payables,
        cash,
        inventoryValue,
        activeProjects: projects.filter((x) => x.status === 'ACTIVE').length,
      },
      cashFlow: {
        moneyIn: sum(payments, 'amount'),
        moneyOut: sum(supplierPayments, 'amount').add(sum(expenses, 'amount')),
      },
      invoiceStatus: Object.entries(
        invoices.reduce<Record<string, number>>(
          (a, x) => ({ ...a, [x.status]: (a[x.status] ?? 0) + 1 }),
          {},
        ),
      ).map(([label, value]) => ({ label, value })),
      expenseCategories: Object.entries(
        expenses.reduce<Record<string, Prisma.Decimal>>(
          (a, x) => ({
            ...a,
            [x.category]: (a[x.category] ?? new Prisma.Decimal(0)).add(
              new Prisma.Decimal(x.amount).sub(x.taxAmount ?? 0),
            ),
          }),
          {},
        ),
      ).map(([label, value]) => ({ label, value })),
      projects: {
        budget: projects.reduce((n, x) => n.add(x.budget), new Prisma.Decimal(0)),
        actualCost: projects.reduce((n, x) => n.add(x.openingActualCost).add(projectExpenseTotals.get(x.id) ?? 0), new Prisma.Decimal(0)),
        revenue: projects.reduce((n, x) => n.add(x.revenue), new Prisma.Decimal(0)),
      },
    };
  }

  async analytics(org: string, q: Record<string, string>) {
    const report = await this.reports(org, q);
    const dates = this.dates(q);
    const timestamps = this.timestamps(q);
    const [invoices, expenses, bills, posSales, posReturns] = await Promise.all([
      this.db.invoice.findMany({
        where: {
          organizationId: org,
          status: { in: ['SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
          ...(dates ? { issueDate: dates } : {}),
        },
        select: { issueDate: true, total: true, taxTotal: true, creditedAmount: true },
      }),
      this.db.expense.findMany({
        where: {
          organizationId: org,
          status: 'APPROVED',
          ...(dates ? { expenseDate: dates } : {}),
        },
        select: { expenseDate: true, amount: true, taxAmount: true },
      }),
      this.db.bill.findMany({
        where: {
          organizationId: org,
          status: { in: ['APPROVED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
          ...(dates ? { issueDate: dates } : {}),
        },
        select: { issueDate: true, total: true, taxTotal: true },
      }),
      this.db.posSale.findMany({
        where: {
          organizationId: org,
          status: 'COMPLETED',
          ...(timestamps ? { createdAt: timestamps } : {}),
        },
        select: { createdAt: true, total: true, taxTotal: true },
      }),
      this.db.posReturn.findMany({
        where: { organizationId: org, ...(timestamps ? { createdAt: timestamps } : {}) },
        select: {
          createdAt: true,
          amount: true,
          productId: true,
          sale: { select: { items: { select: { productId: true, taxRate: true } } } },
        },
      }),
    ]);
    const months = new Map<string, { revenue: Prisma.Decimal; expenses: Prisma.Decimal }>();
    const bucket = (date: Date) => date.toISOString().slice(0, 7);
    for (const x of invoices) {
      const k = bucket(x.issueDate);
      const b = months.get(k) ?? {
        revenue: new Prisma.Decimal(0),
        expenses: new Prisma.Decimal(0),
      };
      b.revenue = b.revenue.add(this.invoiceRevenue(x).income);
      months.set(k, b);
    }
    for (const x of expenses) {
      const k = bucket(x.expenseDate);
      const b = months.get(k) ?? {
        revenue: new Prisma.Decimal(0),
        expenses: new Prisma.Decimal(0),
      };
      b.expenses = b.expenses.add(new Prisma.Decimal(x.amount).sub(x.taxAmount ?? 0));
      months.set(k, b);
    }
    for (const x of bills) {
      const k = bucket(x.issueDate);
      const b = months.get(k) ?? {
        revenue: new Prisma.Decimal(0),
        expenses: new Prisma.Decimal(0),
      };
      b.expenses = b.expenses.add(new Prisma.Decimal(x.total).sub(x.taxTotal ?? 0));
      months.set(k, b);
    }
    for (const x of posSales) {
      const k = bucket(x.createdAt);
      const b = months.get(k) ?? {
        revenue: new Prisma.Decimal(0),
        expenses: new Prisma.Decimal(0),
      };
      b.revenue = b.revenue.add(new Prisma.Decimal(x.total).sub(x.taxTotal ?? 0));
      months.set(k, b);
    }
    for (const x of posReturns) {
      const k = bucket(x.createdAt);
      const b = months.get(k) ?? {
        revenue: new Prisma.Decimal(0),
        expenses: new Prisma.Decimal(0),
      };
      b.revenue = b.revenue.sub(this.posReturnAmounts(x).base);
      months.set(k, b);
    }
    return {
      ...report,
      trend: [...months.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, value]) => ({ month, ...value })),
    };
  }

  async reportData(org: string, q: Record<string, string>) {
    const type = q.type as InsightReportType;
    if (!Object.values(InsightReportType).includes(type))
      throw new BadRequestException('Select a valid report type');

    const dates = this.dates(q);
    const timestamps = this.timestamps(q);
    const range = { from: q.from || null, to: q.to || null };
    const organization = await this.db.organization.findUniqueOrThrow({
      where: { id: org },
      select: { baseCurrency: true },
    });
    const currency = organization.baseCurrency;
    const result = (
      columns: string[],
      rows: Array<Record<string, string | number | null>>,
    ) => ({ type, currency, range, columns, rows });
    const amount = (value: Prisma.Decimal | number) => new Prisma.Decimal(value).toString();
    const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? '';

    if (type === InsightReportType.EXECUTIVE) {
      const report = await this.reports(org, q);
      return result(
        ['Metric', 'Value'],
        Object.entries(report.metrics).map(([metric, value]) => ({
          metric: metric.replace(/([A-Z])/g, ' $1'),
          value: String(value),
        })),
      );
    }

    if (type === InsightReportType.PROFIT_LOSS) {
      const [invoices, expenses, bills, posSales, posReturns] = await Promise.all([
        this.db.invoice.findMany({
          where: {
            organizationId: org,
            status: { in: ['SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
            ...(dates ? { issueDate: dates } : {}),
          },
          select: {
            number: true,
            issueDate: true,
            currency: true,
            total: true,
            taxTotal: true,
            creditedAmount: true,
            customer: { select: { displayName: true } },
          },
          orderBy: { issueDate: 'desc' },
        }),
        this.db.expense.findMany({
          where: {
            organizationId: org,
            status: 'APPROVED',
            ...(dates ? { expenseDate: dates } : {}),
          },
          select: {
            reference: true,
            expenseDate: true,
            merchant: true,
            category: true,
            amount: true,
            taxAmount: true,
            currency: true,
          },
          orderBy: { expenseDate: 'desc' },
        }),
        this.db.bill.findMany({
          where: {
            organizationId: org,
            status: { in: ['APPROVED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'] },
            ...(dates ? { issueDate: dates } : {}),
          },
          select: {
            number: true,
            issueDate: true,
            currency: true,
            total: true,
            taxTotal: true,
            supplier: { select: { displayName: true } },
          },
          orderBy: { issueDate: 'desc' },
        }),
        this.db.posSale.findMany({
          where: {
            organizationId: org,
            status: 'COMPLETED',
            ...(timestamps ? { createdAt: timestamps } : {}),
          },
          select: {
            receiptNumber: true,
            createdAt: true,
            currency: true,
            total: true,
            taxTotal: true,
            customer: { select: { displayName: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.db.posReturn.findMany({
          where: { organizationId: org, ...(timestamps ? { createdAt: timestamps } : {}) },
          select: {
            amount: true,
            createdAt: true,
            productId: true,
            sale: {
              select: {
                receiptNumber: true,
                currency: true,
                customer: { select: { displayName: true } },
                items: { select: { productId: true, taxRate: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      const rows = [
        ...invoices.map((invoice) => ({
          date: day(invoice.issueDate),
          reference: invoice.number,
          description: invoice.customer.displayName,
          type: 'Revenue',
          income: amount(this.invoiceRevenue(invoice).income),
          expense: '0',
          tax: amount(this.invoiceRevenue(invoice).tax),
          currency: invoice.currency,
        })),
        ...expenses.map((expense) => ({
          date: day(expense.expenseDate),
          reference: expense.reference,
          description: `${expense.merchant} · ${expense.category}`,
          type: 'Expense',
          income: '0',
          expense: amount(new Prisma.Decimal(expense.amount).sub(expense.taxAmount)),
          tax: amount(expense.taxAmount),
          currency: expense.currency,
        })),
        ...bills.map((bill) => ({
          date: day(bill.issueDate),
          reference: bill.number,
          description: bill.supplier.displayName,
          type: 'Supplier bill',
          income: '0',
          expense: amount(bill.total.sub(bill.taxTotal)),
          tax: amount(bill.taxTotal),
          currency: bill.currency,
        })),
        ...posSales.map((sale) => ({
          date: day(sale.createdAt),
          reference: sale.receiptNumber,
          description: sale.customer?.displayName ?? 'Point of sale',
          type: 'POS sale',
          income: amount(sale.total.sub(sale.taxTotal)),
          expense: '0',
          tax: amount(sale.taxTotal),
          currency: sale.currency,
        })),
        ...posReturns.map((returned) => {
          const amounts = this.posReturnAmounts(returned);
          return {
            date: day(returned.createdAt),
            reference: returned.sale.receiptNumber,
            description: returned.sale.customer?.displayName ?? 'Point of sale return',
            type: 'POS return',
            income: amount(amounts.base.neg()),
            expense: '0',
            tax: amount(amounts.tax.neg()),
            currency: returned.sale.currency,
          };
        }),
      ].sort((a, b) => b.date.localeCompare(a.date));
      return result(
        ['Date', 'Reference', 'Description', 'Type', 'Income', 'Expense', 'Tax', 'Currency'],
        rows,
      );
    }

    if (type === InsightReportType.CASH_FLOW) {
      const transactions = await this.db.bankTransaction.findMany({
        where: {
          organizationId: org,
          reversedAt: null,
          ...(dates ? { transactionDate: dates } : {}),
        },
        select: {
          transactionDate: true,
          reference: true,
          name: true,
          description: true,
          type: true,
          amount: true,
          reconciliationStatus: true,
          bankAccount: { select: { name: true, currency: true } },
        },
        orderBy: { transactionDate: 'desc' },
      });
      return result(
        ['Date', 'Account', 'Reference', 'Description', 'Direction', 'Amount', 'Status', 'Currency'],
        transactions.map((transaction) => ({
          date: day(transaction.transactionDate),
          account: transaction.bankAccount.name,
          reference: transaction.reference ?? '',
          description: transaction.name || transaction.description,
          direction: transaction.type === 'MONEY_IN' ? 'Money in' : 'Money out',
          amount: amount(transaction.amount),
          status: transaction.reconciliationStatus,
          currency: transaction.bankAccount.currency,
        })),
      );
    }

    if (type === InsightReportType.RECEIVABLES) {
      const invoiceWhere: Prisma.InvoiceWhereInput = {
        organizationId: org,
        status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] },
      };
      const creditInvoiceWhere: Prisma.InvoiceWhereInput = {
        organizationId: org,
        currency,
        status: { notIn: ['DRAFT', 'VOID'] },
      };
      const [invoices, exposures, creditSales] = await Promise.all([
        this.db.invoice.findMany({
          where: { ...invoiceWhere, ...(dates ? { issueDate: dates } : {}) },
          select: {
            customerId: true,
            number: true,
            issueDate: true,
            dueDate: true,
            status: true,
            currency: true,
            total: true,
            paidAmount: true,
            creditedAmount: true,
            customer: { select: { displayName: true, creditLimit: true } },
          },
          orderBy: { dueDate: 'asc' },
        }),
        this.db.invoice.groupBy({
          by: ['customerId'],
          where: creditInvoiceWhere,
          _sum: { total: true, paidAmount: true, creditedAmount: true },
        }),
        this.db.posSale.findMany({
          where: {
            organizationId: org,
            customerId: { not: null },
            status: 'COMPLETED',
            payments: { some: { method: 'CREDIT', status: 'APPROVED' } },
          },
          select: {
            id: true,
            customerId: true,
            receiptNumber: true,
            createdAt: true,
            currency: true,
            customer: { select: { displayName: true, creditLimit: true } },
            payments: {
              where: { method: 'CREDIT', status: 'APPROVED' },
              select: { amount: true },
            },
            returns: { select: { creditAmount: true } },
            creditPayments: { select: { amount: true } },
          },
        }),
      ]);
      const exposureByCustomer = new Map(
        exposures.map((entry) => [
          entry.customerId,
          Prisma.Decimal.max(
            0,
            (entry._sum?.total ?? new Prisma.Decimal(0))
              .sub(entry._sum?.paidAmount ?? new Prisma.Decimal(0))
              .sub(entry._sum?.creditedAmount ?? new Prisma.Decimal(0)),
          ),
        ]),
      );
      const posBalances = new Map<
        string,
        { credit: Prisma.Decimal; returned: Prisma.Decimal; settled: Prisma.Decimal; balance: Prisma.Decimal }
      >();
      for (const sale of creditSales) {
        if (!sale.customerId) continue;
        const credit = sale.payments.reduce(
          (sum, payment) => sum.add(payment.amount),
          new Prisma.Decimal(0),
        );
        const returned = sale.returns.reduce(
          (sum, item) => sum.add(item.creditAmount),
          new Prisma.Decimal(0),
        );
        const settled = sale.creditPayments.reduce(
          (sum, payment) => sum.add(payment.amount),
          new Prisma.Decimal(0),
        );
        const current = Prisma.Decimal.max(0, credit.sub(returned).sub(settled));
        posBalances.set(sale.id, { credit, returned, settled, balance: current });
        exposureByCustomer.set(
          sale.customerId,
          (exposureByCustomer.get(sale.customerId) ?? new Prisma.Decimal(0)).add(current),
        );
      }
      const creditColumns = (customerId: string, customerCreditLimit: Prisma.Decimal, rowCurrency: string) => {
        if (rowCurrency !== currency) return { creditLimit: '', currentExposure: '', creditHeadroom: '' };
        const customerExposure = exposureByCustomer.get(customerId) ?? new Prisma.Decimal(0);
        return {
          creditLimit: amount(customerCreditLimit),
          currentExposure: amount(customerExposure),
          creditHeadroom: amount(customerCreditLimit.sub(customerExposure)),
        };
      };
      const rows = [
        ...invoices.map((invoice) => ({
          recordType: 'Invoice',
          reference: invoice.number,
          issueDate: day(invoice.issueDate),
          dueDate: day(invoice.dueDate),
          customer: invoice.customer.displayName,
          status: invoice.status,
          total: amount(invoice.total),
          paid: amount(invoice.paidAmount),
          creditNote: amount(invoice.creditedAmount),
          balance: amount(
            Prisma.Decimal.max(
              0,
              invoice.total.sub(invoice.paidAmount).sub(invoice.creditedAmount),
            ),
          ),
          ...creditColumns(invoice.customerId, invoice.customer.creditLimit, invoice.currency),
          currency: invoice.currency,
        })),
        ...creditSales.flatMap((sale) => {
          const balances = posBalances.get(sale.id);
          const issueDate = day(sale.createdAt);
          if (
            !sale.customerId ||
            !sale.customer ||
            !balances ||
            !balances.balance.gt(0) ||
            (range.from && issueDate < range.from) ||
            (range.to && issueDate > range.to)
          )
            return [];
          return [{
            recordType: 'POS credit',
            reference: sale.receiptNumber,
            issueDate,
            dueDate: '',
            customer: sale.customer.displayName,
            status: 'OUTSTANDING',
            total: amount(balances.credit),
            paid: amount(balances.settled),
            creditNote: amount(balances.returned),
            balance: amount(balances.balance),
            ...creditColumns(sale.customerId, sale.customer.creditLimit, sale.currency),
            currency: sale.currency,
          }];
        }),
      ].sort((a, b) => a.issueDate.localeCompare(b.issueDate));
      return result(
        ['Record type', 'Reference', 'Issue date', 'Due date', 'Customer', 'Status', 'Total', 'Paid', 'Credit note / return', 'Balance', `Credit limit (${currency})`, `Current exposure (${currency})`, `Credit headroom (${currency})`, 'Currency'],
        rows.filter((row) => Number(row.balance) > 0),
      );
    }

    if (type === InsightReportType.PAYABLES) {
      const bills = await this.db.bill.findMany({
        where: {
          organizationId: org,
          status: { in: ['APPROVED', 'PARTIALLY_PAID', 'OVERDUE'] },
          ...(dates ? { issueDate: dates } : {}),
        },
        select: {
          number: true,
          issueDate: true,
          dueDate: true,
          status: true,
          currency: true,
          total: true,
          paidAmount: true,
          supplier: { select: { displayName: true } },
        },
        orderBy: { dueDate: 'asc' },
      });
      return result(
        ['Bill', 'Issue date', 'Due date', 'Supplier', 'Status', 'Bill total', 'Paid', 'Balance', 'Currency'],
        bills
          .map((bill) => ({
            bill: bill.number,
            issueDate: day(bill.issueDate),
            dueDate: day(bill.dueDate),
            supplier: bill.supplier.displayName,
            status: bill.status,
            total: amount(bill.total),
            paid: amount(bill.paidAmount),
            balance: amount(Prisma.Decimal.max(0, bill.total.sub(bill.paidAmount))),
            currency: bill.currency,
          }))
          .filter((bill) => Number(bill.balance) > 0),
      );
    }

    if (type === InsightReportType.INVENTORY) {
      const [products, movements] = await Promise.all([
        this.db.product.findMany({
          where: { organizationId: org, type: 'PRODUCT' },
          select: {
            id: true,
            sku: true,
            name: true,
            category: true,
            isActive: true,
            costPrice: true,
            reorderLevel: true,
          },
          orderBy: { name: 'asc' },
        }),
        this.db.stockMovement.findMany({
          where: {
            organizationId: org,
            ...(q.to ? { movementDate: { lte: this.date(q.to) } } : {}),
          },
          select: { productId: true, quantity: true, type: true },
        }),
      ]);
      const stock = new Map<string, Prisma.Decimal>();
      for (const movement of movements) {
        const sign = ['ISSUE', 'TRANSFER_OUT'].includes(movement.type) ? -1 : 1;
        stock.set(
          movement.productId,
          (stock.get(movement.productId) ?? new Prisma.Decimal(0)).add(
            movement.quantity.mul(sign),
          ),
        );
      }
      return result(
        ['SKU', 'Item', 'Category', 'Status', 'On hand', 'Reorder level', 'Unit cost', 'Stock value'],
        products.map((product) => {
          const quantity = stock.get(product.id) ?? new Prisma.Decimal(0);
          return {
            sku: product.sku,
            item: product.name,
            category: product.category ?? '',
            status: product.isActive ? 'ACTIVE' : 'INACTIVE',
            onHand: amount(quantity),
            reorderLevel: amount(product.reorderLevel),
            unitCost: amount(product.costPrice),
            stockValue: amount(quantity.mul(product.costPrice)),
          };
        }),
      );
    }

    const projects = await this.db.project.findMany({
      where: { organizationId: org, ...(dates ? { startDate: dates } : {}) },
      select: {
        code: true,
        name: true,
        client: true,
        owner: true,
        status: true,
        startDate: true,
        endDate: true,
        budget: true,
        openingActualCost: true,
        revenue: true,
        id: true,
      },
      orderBy: { startDate: 'desc' },
    });
    const projectExpenses = await this.db.expense.groupBy({
      by: ['projectId'],
      where: {
        organizationId: org,
        projectId: { in: projects.map((project) => project.id) },
        status: 'APPROVED',
      },
      _sum: { amount: true, taxAmount: true },
    });
    const costs = new Map(
      projectExpenses.map((expense) => [
        expense.projectId,
        (expense._sum.amount ?? new Prisma.Decimal(0)).sub(
          expense._sum.taxAmount ?? new Prisma.Decimal(0),
        ),
      ]),
    );
    return result(
      ['Code', 'Project', 'Client', 'Owner', 'Status', 'Start date', 'End date', 'Budget', 'Actual cost', 'Revenue', 'Budget remaining'],
      projects.map((project) => {
        const actualCost = project.openingActualCost.add(costs.get(project.id) ?? 0);
        return {
          code: project.code,
          project: project.name,
          client: project.client ?? '',
          owner: project.owner,
          status: project.status,
          startDate: day(project.startDate),
          endDate: day(project.endDate),
          budget: amount(project.budget),
          actualCost: amount(actualCost),
          revenue: amount(project.revenue),
          budgetRemaining: amount(project.budget.sub(actualCost)),
        };
      }),
    );
  }

  savedReports(org: string, q: Record<string, string>) {
    return this.db.savedReport.findMany({
      where: {
        organizationId: org,
        ...(q.archived === 'true'
          ? { isArchived: true }
          : q.archived === 'all'
            ? {}
            : { isArchived: false }),
      },
      orderBy: { updatedAt: 'desc' },
    });
  }
  createReport(org: string, d: SavedReportDto) {
    const dateFrom = d.dateFrom ? this.date(d.dateFrom) : undefined;
    const dateTo = d.dateTo ? this.date(d.dateTo) : undefined;
    if (dateFrom && dateTo && dateFrom > dateTo)
      throw new BadRequestException('From date must be before to date');
    return this.db.savedReport.create({
      data: {
        ...d,
        name: d.name.trim(),
        description: d.description?.trim() || undefined,
        dateFrom,
        dateTo,
        organizationId: org,
      },
    });
  }
  async reportStatus(org: string, id: string, isArchived: boolean) {
    await this.report(org, id);
    return this.db.savedReport.update({ where: { id }, data: { isArchived } });
  }
  async deleteReport(org: string, id: string) {
    await this.report(org, id);
    await this.db.savedReport.delete({ where: { id } });
    return { deleted: true };
  }
  aiHistory(org: string) {
    return this.db.aiInsight.findMany({
      where: { organizationId: org },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }
  async queryAi(org: string, question: string) {
    const r = await this.reports(org, {});
    const m = r.metrics;
    const lower = question.toLowerCase();
    const fmt = (x: unknown) =>
      `${r.currency} ${Number(x).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
    let answer = `Current overview: revenue is ${fmt(m.revenue)}, expenses are ${fmt(m.expenses)}, and profit is ${fmt(m.profit)}. Cash is ${fmt(m.cash)}.`;
    if (lower.includes('receiv'))
      answer = `Outstanding receivables are ${fmt(m.receivables)}. Review overdue and partially paid invoices in Sales & income before following up.`;
    else if (lower.includes('payable') || lower.includes('supplier'))
      answer = `Outstanding payables are ${fmt(m.payables)}. Compare due dates with available cash of ${fmt(m.cash)} before scheduling supplier payments.`;
    else if (lower.includes('inventory') || lower.includes('stock'))
      answer = `Inventory is currently valued at ${fmt(m.inventoryValue)} using recorded stock movements and item cost prices.`;
    else if (lower.includes('profit') || lower.includes('expense'))
      answer = `Revenue is ${fmt(m.revenue)}, recorded expenses and bills are ${fmt(m.expenses)}, leaving profit of ${fmt(m.profit)} for the selected all-time view.`;
    return this.db.aiInsight.create({
      data: { organizationId: org, question: question.trim(), answer },
    });
  }
  async clearAi(org: string) {
    const result = await this.db.aiInsight.deleteMany({ where: { organizationId: org } });
    return { deleted: result.count };
  }
  workbooks(org: string) {
    return this.db.workbookConnection.findMany({
      where: { organizationId: org },
      orderBy: { updatedAt: 'desc' },
    });
  }
  createWorkbook(org: string, d: WorkbookDto) {
    return this.db.workbookConnection.create({
      data: {
        ...d,
        name: d.name.trim(),
        fileName: d.fileName?.trim() || undefined,
        organizationId: org,
      },
    });
  }
  async workbookStatus(org: string, id: string, status: SyncStatus) {
    await this.workbook(org, id);
    return this.db.workbookConnection.update({
      where: { id },
      data: { status, errorMessage: null },
    });
  }
  async runSync(org: string, id: string, d: RunSyncDto) {
    const workbook = await this.workbook(org, id);
    if (workbook.status === 'PAUSED')
      throw new BadRequestException('Resume this connection before syncing');
    if (workbook.direction === 'IMPORT' && d.rowCount === undefined)
      throw new BadRequestException('Choose a CSV file before running an import');
    const rowsSynced = d.rowCount ?? (await this.sourceCount(org, workbook.dataSource));
    return this.db.workbookConnection.update({
      where: { id },
      data: {
        rowsSynced,
        lastSyncedAt: new Date(),
        fileName: d.fileName?.trim() || workbook.fileName,
        status: 'ACTIVE',
        errorMessage: null,
      },
    });
  }
  async deleteWorkbook(org: string, id: string) {
    await this.workbook(org, id);
    await this.db.workbookConnection.delete({ where: { id } });
    return { deleted: true };
  }

  private invoiceRevenue(invoice: {
    total: Prisma.Decimal;
    taxTotal?: Prisma.Decimal;
    creditedAmount: Prisma.Decimal;
  }) {
    const tax = new Prisma.Decimal(invoice.taxTotal ?? 0);
    const total = new Prisma.Decimal(invoice.total);
    const credited = new Prisma.Decimal(invoice.creditedAmount ?? 0);
    const creditedTax = total.gt(0) ? credited.mul(tax).div(total) : new Prisma.Decimal(0);
    return {
      income: total.sub(tax).sub(credited.sub(creditedTax)),
      tax: tax.sub(creditedTax),
    };
  }

  private posReturnAmounts(returned: {
    amount: Prisma.Decimal;
    productId: string;
    sale: { items: Array<{ productId: string; taxRate: Prisma.Decimal }> };
  }) {
    const item = returned.sale.items.find(({ productId }) => productId === returned.productId);
    if (!item)
      throw new BadRequestException('POS return is missing its original sale item tax details');
    const base = returned.amount.div(new Prisma.Decimal(1).add(item.taxRate.div(100)));
    return { base, tax: returned.amount.sub(base) };
  }

  private dates(q: Record<string, string>) {
    if (!q.from && !q.to) return undefined;
    const from = q.from ? this.date(q.from) : undefined;
    const to = q.to ? this.date(q.to) : undefined;
    if (from && to && from > to) throw new BadRequestException('From date must be before to date');
    return { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  }
  private timestamps(q: Record<string, string>) {
    const range = this.dates(q);
    if (!range) return undefined;
    return {
      ...(range.gte ? { gte: range.gte } : {}),
      ...(range.lte ? { lt: new Date(range.lte.getTime() + 24 * 60 * 60 * 1000) } : {}),
    };
  }
  private date(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException('Enter a valid date');
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
      throw new BadRequestException('Enter a valid date');
    return date;
  }
  private async report(org: string, id: string) {
    const item = await this.db.savedReport.findFirst({ where: { id, organizationId: org } });
    if (!item) throw new NotFoundException('Saved report not found');
    return item;
  }
  private async workbook(org: string, id: string) {
    const item = await this.db.workbookConnection.findFirst({ where: { id, organizationId: org } });
    if (!item) throw new NotFoundException('Workbook connection not found');
    return item;
  }
  private async sourceCount(org: string, source: string) {
    const map: Record<string, () => Promise<number>> = {
      invoices: () => this.db.invoice.count({ where: { organizationId: org } }),
      expenses: () => this.db.expense.count({ where: { organizationId: org } }),
      products: () => this.db.product.count({ where: { organizationId: org } }),
      projects: () => this.db.project.count({ where: { organizationId: org } }),
      customers: () => this.db.customer.count({ where: { organizationId: org } }),
      suppliers: () => this.db.supplier.count({ where: { organizationId: org } }),
    };
    return map[source]?.() ?? 0;
  }
}
