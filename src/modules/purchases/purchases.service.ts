import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  BillStatus,
  ExpenseStatus,
  Prisma,
  PurchaseOrderStatus,
  PurchaseRequestStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.ts';
import { assertDifferentActors, assertMakerChecker } from '../../common/approval-separation.ts';
import { assertBranch } from '../../common/branch-scope.ts';
import {
  postAutomaticJournal,
  reverseAutomaticJournal,
} from '../../common/automatic-accounting.ts';
import { WorkflowService } from '../workflow/workflow.service.ts';
import { matchesTaxJurisdiction, taxRateVersionAt } from '../operations/tax-rate.utils.ts';
import { addPaymentTermDays, parsePaymentTermDays, paymentTermLabel } from '../../common/payment-terms.ts';
import {
  BillDto,
  ExpenseDto,
  GoodsReceivedNoteDto,
  OrderDto,
  PurchaseLineDto,
  RequestDto,
  SupplierDto,
  SupplierPaymentDto,
} from './dto/purchases.dto.ts';

type PurchaseLineSnapshot = PurchaseLineDto & {
  taxName: string;
  taxAmount: number;
  lineTotal: number;
};

type ApplicableTaxRate = {
  id: string;
  version: number;
  name: string;
  rate: Prisma.Decimal;
};

@Injectable()
export class PurchasesService {
  constructor(
    private readonly db: PrismaService,
    private readonly workflows?: WorkflowService,
  ) {}
  private totals(items: PurchaseLineSnapshot[]) {
    const subtotal = items.reduce(
      (s, x) =>
        s.add(
          new Prisma.Decimal(x.quantity)
            .mul(x.unitPrice)
            .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP),
        ),
      new Prisma.Decimal(0),
    );
    const taxTotal = items.reduce((sum, item) => sum.add(item.taxAmount), new Prisma.Decimal(0));
    const total = subtotal.add(taxTotal);
    return { subtotal, taxTotal, total };
  }
  private async applicableTaxRates(org: string, ids: string[], asOf: string) {
    if (!ids.length) return new Map<string, ApplicableTaxRate>();
    const [organization, rates] = await Promise.all([
      this.db.organization.findUniqueOrThrow({
        where: { id: org },
        select: { countryCode: true, taxJurisdiction: true },
      }),
      this.db.taxRate.findMany({
        where: { organizationId: org, id: { in: ids } },
        include: { revisions: true },
      }),
    ]);
    const byId = new Map(rates.map((rate) => [rate.id, rate]));
    const snapshots = new Map<string, ApplicableTaxRate>();
    for (const id of ids) {
      const rate = byId.get(id);
      if (!rate)
        throw new BadRequestException('Selected tax rate does not belong to this organization');
      const version = taxRateVersionAt(rate, rate.revisions, asOf);
      if (!version || !version.isActive)
        throw new BadRequestException('Selected tax rate is not active on the transaction date');
      if (!matchesTaxJurisdiction(version, organization.countryCode, organization.taxJurisdiction))
        throw new BadRequestException(
          'Selected tax rate does not apply to the company country or tax jurisdiction',
        );
      snapshots.set(id, {
        id: rate.id,
        version: version.version,
        name: version.name,
        rate: new Prisma.Decimal(version.rate),
      });
    }
    return snapshots;
  }
  private async taxSnapshots(org: string, items: PurchaseLineDto[], asOf: string) {
    const ids = [...new Set(items.flatMap((item) => (item.taxRateId ? [item.taxRateId] : [])))];
    const rates = await this.applicableTaxRates(org, ids, asOf);
    return items.map((item): PurchaseLineSnapshot => {
      if (!item.taxRateId && item.taxRateVersion !== undefined)
        throw new BadRequestException('A tax rate version requires a selected tax rate');
      const snapshot = item.taxRateId ? rates.get(item.taxRateId) : undefined;
      if (item.taxRateId && !snapshot)
        throw new BadRequestException('Selected tax rate is unavailable');
      if (snapshot && item.taxRateVersion !== undefined && snapshot.version !== item.taxRateVersion)
        throw new BadRequestException(
          'Selected tax rate version is not effective on the transaction date',
        );
      const taxRate = snapshot?.rate ?? new Prisma.Decimal(item.taxRate ?? 0);
      const base = new Prisma.Decimal(item.quantity)
        .mul(item.unitPrice)
        .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      const taxAmount = base.mul(taxRate).div(100).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
      return {
        ...item,
        taxRateId: snapshot?.id,
        taxRateVersion: snapshot?.version,
        taxRate: taxRate.toNumber(),
        taxName:
          snapshot?.name ?? item.taxName?.trim() ?? (taxRate.gt(0) ? 'Custom tax' : 'No tax'),
        taxAmount: taxAmount.toNumber(),
        lineTotal: base.add(taxAmount).toNumber(),
      };
    });
  }
  private async currency(org: string, requested?: string) {
    if (requested) return requested.toUpperCase();
    const organization = await this.db.organization.findUniqueOrThrow({
      where: { id: org },
      select: { baseCurrency: true },
    });
    return organization.baseCurrency;
  }
  private async nextBillNumber(org: string) {
    const bills = await this.db.bill.findMany({
      where: { organizationId: org },
      select: { number: true },
    });
    const last = bills.reduce((highest, bill) => {
      const match = /^BILL-(\d+)$/i.exec(bill.number);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    return `BILL-${String(last + 1).padStart(5, '0')}`;
  }
  private markOverdue(org: string) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    return this.db.bill.updateMany({
      where: {
        organizationId: org,
        dueDate: { lt: today },
        status: { in: ['APPROVED', 'PARTIALLY_PAID'] },
      },
      data: { status: 'OVERDUE' },
    });
  }
  private filter(org: string, q: Record<string, string>) {
    return {
      organizationId: org,
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' as const } },
              { supplier: { displayName: { contains: q.search, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
    };
  }
  async summary(org: string) {
    await this.markOverdue(org);
    const [suppliers, requests, orders, bills, expenses] = await this.db.$transaction([
      this.db.supplier.count({ where: { organizationId: org, isActive: true } }),
      this.db.purchaseRequest.count({ where: { organizationId: org, status: 'PENDING' } }),
      this.db.purchaseOrder.aggregate({
        where: { organizationId: org, status: { notIn: ['CANCELLED', 'BILLED'] } },
        _sum: { total: true },
      }),
      this.db.bill.aggregate({
        where: { organizationId: org, status: { in: ['APPROVED', 'PARTIALLY_PAID', 'OVERDUE'] } },
        _sum: { total: true, paidAmount: true },
      }),
      this.db.expense.aggregate({
        where: { organizationId: org, status: 'APPROVED' },
        _sum: { amount: true },
      }),
    ]);
    return {
      suppliers,
      pendingRequests: requests,
      openOrders: orders._sum.total ?? 0,
      payable: (bills._sum.total ?? new Prisma.Decimal(0)).sub(bills._sum.paidAmount ?? 0),
      expenses: expenses._sum.amount ?? 0,
    };
  }
  suppliers(org: string, q: Record<string, string>) {
    return this.db.supplier.findMany({
      where: {
        organizationId: org,
        ...(q.search ? { displayName: { contains: q.search, mode: 'insensitive' } } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  async createSupplier(org: string, d: SupplierDto) {
    await assertBranch(this.db, org, d.branchId);
    const paymentTermsDays = d.paymentTermsDays ?? parsePaymentTermDays(d.paymentTerms);
    return this.db.supplier.create({
      data: {
        ...d,
        paymentTermsDays,
        paymentTerms: d.paymentTermsDays === undefined ? d.paymentTerms : paymentTermLabel(paymentTermsDays),
        organizationId: org,
      },
    });
  }
  async updateSupplier(org: string, id: string, d: SupplierDto) {
    const current = await this.supplier(org, id);
    const paymentTermsDays = d.paymentTermsDays ?? (d.paymentTerms !== undefined
      ? parsePaymentTermDays(d.paymentTerms)
      : current.paymentTermsDays);
    return this.db.supplier.update({
      where: { id },
      data: {
        ...d,
        paymentTermsDays,
        paymentTerms: d.paymentTermsDays !== undefined ? paymentTermLabel(paymentTermsDays) : d.paymentTerms,
      },
    });
  }
  async archiveSupplier(org: string, id: string) {
    await this.supplier(org, id);
    return this.db.supplier.update({ where: { id }, data: { isActive: false } });
  }
  async deleteSupplier(org: string, id: string) {
    const supplier = await this.supplier(org, id);
    if (supplier.isActive) throw new BadRequestException('Archive the supplier before deleting it');
    const [orders, bills, payments, expenses] = await this.db.$transaction([
      this.db.purchaseOrder.count({ where: { organizationId: org, supplierId: id } }),
      this.db.bill.count({ where: { organizationId: org, supplierId: id } }),
      this.db.supplierPayment.count({ where: { organizationId: org, supplierId: id } }),
      this.db.expense.count({ where: { organizationId: org, supplierId: id } }),
    ]);
    if (orders || bills || payments || expenses)
      throw new BadRequestException(
        'This supplier has financial history and cannot be permanently deleted',
      );
    await this.db.supplier.delete({ where: { id } });
    return { deleted: true };
  }
  async restoreSupplier(org: string, id: string) {
    await this.supplier(org, id);
    return this.db.supplier.update({ where: { id }, data: { isActive: true } });
  }
  private async supplier(org: string, id: string) {
    const x = await this.db.supplier.findFirst({ where: { id, organizationId: org } });
    if (!x) throw new NotFoundException('Supplier not found');
    return x;
  }
  requests(org: string, q: Record<string, string>) {
    return this.db.purchaseRequest.findMany({
      where: {
        organizationId: org,
        ...(q.status ? { status: q.status as never } : {}),
        ...(q.search
          ? {
              OR: [
                { number: { contains: q.search, mode: 'insensitive' } },
                { requestedBy: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }
  async createRequest(org: string, actorEmail: string, d: RequestDto) {
    await assertBranch(this.db, org, d.branchId);
    const items = await this.taxSnapshots(org, d.items, d.requiredDate);
    const { total } = this.totals(items);
    const currency = await this.currency(org, d.currency);
    return this.db.purchaseRequest.create({
      data: {
        ...d,
        requestedBy: actorEmail,
        currency,
        organizationId: org,
        status: 'PENDING',
        requiredDate: new Date(d.requiredDate),
        items: items as unknown as Prisma.InputJsonValue,
        total,
      },
    });
  }
  async requestStatus(
    org: string,
    id: string,
    status: PurchaseRequestStatus,
    actorEmail: string,
  ) {
    const x = await this.db.purchaseRequest.findFirst({ where: { id, organizationId: org } });
    if (!x) throw new NotFoundException('Purchase request not found');
    if (['REJECTED', 'CANCELLED', 'CONVERTED'].includes(x.status))
      throw new BadRequestException('Purchase request is already closed');
    const allowed: Record<string, string[]> = {
      DRAFT: ['PENDING', 'CANCELLED'],
      PENDING: ['APPROVED', 'REJECTED', 'CANCELLED'],
      APPROVED: ['CANCELLED'],
    };
    if (!allowed[x.status]?.includes(status))
      throw new BadRequestException('Invalid purchase request status transition');
    if (status === 'APPROVED')
      await assertMakerChecker(this.db, org, 'PURCHASE_REQUEST', x.requestedBy, actorEmail);
    return this.db.purchaseRequest.update({
      where: { id },
      data: { status, ...(status === 'APPROVED' ? { approvedBy: actorEmail } : {}) },
    });
  }
  orders(org: string, q: Record<string, string>) {
    return this.db.purchaseOrder.findMany({
      where: this.filter(org, q),
      include: { supplier: true, request: true, goodsReceivedNotes: { select: { items: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }
  goodsReceivedNotes(org: string, q: Record<string, string>) {
    return this.db.goodsReceivedNote.findMany({
      where: {
        organizationId: org,
        ...(q.search
          ? {
              OR: [
                { reference: { contains: q.search, mode: 'insensitive' as const } },
                { supplierReference: { contains: q.search, mode: 'insensitive' as const } },
                { purchaseOrder: { number: { contains: q.search, mode: 'insensitive' as const } } },
                { supplier: { displayName: { contains: q.search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      include: {
        supplier: true,
        purchaseOrder: { select: { id: true, number: true, currency: true, items: true } },
        warehouse: { select: { id: true, code: true, name: true } },
        recordedBy: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
      orderBy: [{ receivedDate: 'desc' }, { createdAt: 'desc' }],
    });
  }
  async goodsReceivedNoteOptions(org: string) {
    const [products, warehouses] = await Promise.all([
      this.db.product.findMany({
        where: { organizationId: org, isActive: true, type: 'PRODUCT' },
        select: { id: true, sku: true, name: true, unit: true },
        orderBy: { name: 'asc' },
      }),
      this.db.warehouse.findMany({
        where: { organizationId: org, isActive: true },
        select: { id: true, branchId: true, code: true, name: true, isDefault: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    return { products, warehouses };
  }
  async createGoodsReceivedNote(org: string, actorId: string, d: GoodsReceivedNoteDto) {
    const reference = d.reference.trim();
    if (!reference) throw new BadRequestException('GRN reference is required');
    return this.db.$transaction(
      async (tx) => {
        const order = await tx.purchaseOrder.findFirst({
          where: { id: d.purchaseOrderId, organizationId: org },
        });
        if (!order) throw new NotFoundException('Purchase order not found');
        if (['DRAFT', 'CANCELLED'].includes(order.status))
          throw new BadRequestException('Only an issued purchase order can receive goods');
        const warehouse = await tx.warehouse.findFirst({
          where: { id: d.warehouseId, organizationId: org, isActive: true },
        });
        if (!warehouse) throw new NotFoundException('Active stock location not found');
        if (order.branchId && warehouse.branchId !== order.branchId)
          throw new BadRequestException(
            'The receiving stock location must belong to the purchase order branch',
          );
        const orderItems = Array.isArray(order.items)
          ? (order.items as Array<Record<string, unknown>>)
          : [];
        if (!orderItems.length)
          throw new BadRequestException('Purchase order has no receivable items');
        const seen = new Set<number>();
        for (const line of d.items) {
          if (
            !Number.isInteger(line.orderLineIndex) ||
            line.orderLineIndex < 0 ||
            line.orderLineIndex >= orderItems.length
          )
            throw new BadRequestException('A received item does not match a purchase order line');
          if (seen.has(line.orderLineIndex))
            throw new BadRequestException('Each purchase order line can appear only once per GRN');
          seen.add(line.orderLineIndex);
          const split = line.acceptedQuantity + line.damagedQuantity + line.rejectedQuantity;
          if (Math.abs(split - line.receivedQuantity) > 0.00001)
            throw new BadRequestException(
              'Received quantity must equal accepted, damaged and rejected quantities',
            );
          for (const quantity of [
            line.receivedQuantity,
            line.acceptedQuantity,
            line.damagedQuantity,
            line.rejectedQuantity,
          ])
            if (Math.abs(quantity * 10000 - Math.round(quantity * 10000)) > 0.00001)
              throw new BadRequestException(
                'Received quantities can have at most four decimal places',
              );
        }
        const duplicate = await tx.goodsReceivedNote.findFirst({
          where: { organizationId: org, reference },
        });
        if (duplicate) throw new BadRequestException('A GRN with this reference already exists');
        const prior = await tx.goodsReceivedNote.findMany({
          where: { organizationId: org, purchaseOrderId: order.id },
          select: { items: true },
        });
        const previouslyReceived = new Map<number, number>();
        for (const note of prior)
          for (const item of (Array.isArray(note.items) ? note.items : []) as Array<
            Record<string, unknown>
          >) {
            const index = Number(item.orderLineIndex);
            previouslyReceived.set(
              index,
              (previouslyReceived.get(index) ?? 0) + Number(item.receivedQuantity ?? 0),
            );
          }
        let complete = true;
        for (const line of d.items) {
          const ordered = Number(orderItems[line.orderLineIndex]?.quantity ?? 0);
          const received =
            (previouslyReceived.get(line.orderLineIndex) ?? 0) + line.receivedQuantity;
          if (ordered <= 0 || received - ordered > 0.00001)
            throw new BadRequestException(
              `Received quantity exceeds the ordered quantity for ${String(orderItems[line.orderLineIndex]?.name ?? 'an item')}`,
            );
        }
        for (let i = 0; i < orderItems.length; i++) {
          const ordered = Number(orderItems[i]?.quantity ?? 0);
          const next =
            (previouslyReceived.get(i) ?? 0) +
            (d.items.find((item) => item.orderLineIndex === i)?.receivedQuantity ?? 0);
          if (next + 0.00001 < ordered) complete = false;
        }
        const normalizedItems: Array<
          GoodsReceivedNoteDto['items'][number] & {
            itemName: string;
            itemDescription: string;
            orderedQuantity: number;
            unitCost: number;
            outstandingQuantity: number;
          }
        > = [];
        const inventoryProducts = new Map<string, { id: string; name: string }>();
        for (const line of d.items) {
          const orderItem = orderItems[line.orderLineIndex];
          if (!orderItem)
            throw new BadRequestException('A received item does not match a purchase order line');
          const mappedProductId =
            typeof orderItem.productId === 'string' ? orderItem.productId : undefined;
          if (mappedProductId && line.productId && mappedProductId !== line.productId)
            throw new BadRequestException(
              'This purchase order line is already mapped to a different inventory product',
            );
          const productId = mappedProductId ?? line.productId;
          if (line.acceptedQuantity > 0 && !productId)
            throw new BadRequestException(
              'Select an inventory product for every accepted quantity',
            );
          const product = productId
            ? await tx.product.findFirst({
                where: { id: productId, organizationId: org, isActive: true, type: 'PRODUCT' },
                select: { id: true, name: true },
              })
            : null;
          if (productId && !product)
            throw new BadRequestException('Select an active inventory product for received goods');
          if (product) inventoryProducts.set(product.id, product);
          normalizedItems.push({
            ...line,
            productId,
            itemName: String(orderItem.name ?? ''),
            itemDescription: String(orderItem.description ?? ''),
            orderedQuantity: Number(orderItem.quantity ?? 0),
            unitCost: Number(orderItem.unitPrice ?? 0),
            outstandingQuantity: Math.max(
              0,
              Number(orderItem.quantity ?? 0) -
                (previouslyReceived.get(line.orderLineIndex) ?? 0) -
                line.receivedQuantity,
            ),
          });
        }
        const mappedOrderItems = orderItems.map((item, index) => {
          const receivedLine = normalizedItems.find((line) => line.orderLineIndex === index);
          return receivedLine?.productId ? { ...item, productId: receivedLine.productId } : item;
        });
        const note = await tx.goodsReceivedNote.create({
          data: {
            organizationId: org,
            purchaseOrderId: order.id,
            supplierId: order.supplierId,
            warehouseId: warehouse.id,
            recordedById: actorId,
            reference,
            supplierReference: d.supplierReference?.trim() || null,
            receivedDate: new Date(`${d.receivedDate.slice(0, 10)}T00:00:00.000Z`),
            items: normalizedItems as unknown as Prisma.InputJsonValue,
            notes: d.notes?.trim() || null,
          },
        });
        for (const line of normalizedItems) {
          if (line.acceptedQuantity <= 0 || !line.productId) continue;
          const product = inventoryProducts.get(line.productId);
          if (!product)
            throw new BadRequestException('Select an active inventory product for accepted goods');
          const movement = await tx.stockMovement.create({
            data: {
              organizationId: org,
              productId: product.id,
              warehouseId: warehouse.id,
              type: 'RECEIPT',
              quantity: new Prisma.Decimal(line.acceptedQuantity),
              unitCost: new Prisma.Decimal(line.unitCost),
              movementDate: new Date(`${d.receivedDate.slice(0, 10)}T00:00:00.000Z`),
              reference: `${reference}-${line.orderLineIndex + 1}`,
              performedById: actorId,
              notes: `Accepted goods from ${reference} / ${order.number}`,
            },
          });
          const stockValue = new Prisma.Decimal(line.acceptedQuantity).mul(line.unitCost);
          if (stockValue.gt(0))
            await postAutomaticJournal(tx, {
              organizationId: org,
              number: `AUTO-GRN-${movement.id}`,
              journalDate: movement.movementDate,
              description: `Inventory receipt ${reference}`,
              lines: [
                { accountCode: '1300', debit: stockValue, credit: 0, memo: product.name },
                { accountCode: '2000', debit: 0, credit: stockValue, memo: 'Inventory received' },
              ],
            });
        }
        await tx.purchaseOrder.update({
          where: { id: order.id },
          data: {
            status: complete ? 'RECEIVED' : 'PARTIALLY_RECEIVED',
            items: mappedOrderItems as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: org,
            actorId,
            action: 'CREATE',
            entityType: 'GoodsReceivedNote',
            entityId: note.id,
            metadata: {
              reference,
              purchaseOrder: order.number,
              warehouse: warehouse.name,
              items: normalizedItems,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        return note;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
  async createOrder(org: string, actorEmail: string, d: OrderDto) {
    await assertBranch(this.db, org, d.branchId);
    await this.supplier(org, d.supplierId);
    if (new Date(d.deliveryDate) < new Date(d.orderDate))
      throw new BadRequestException('Delivery date cannot be before order date');
    if (d.requestId) {
      const r = await this.db.purchaseRequest.findFirst({
        where: { id: d.requestId, organizationId: org, status: 'APPROVED' },
        select: { requestedBy: true, approvedBy: true },
      });
      if (!r) throw new BadRequestException('Only an approved request can become an order');
      assertDifferentActors(actorEmail, [
        { email: r.requestedBy, duty: 'request creator' },
        { email: r.approvedBy, duty: 'request approver' },
      ]);
    }
    const items = await this.taxSnapshots(org, d.items, d.orderDate);
    const t = this.totals(items);
    const currency = await this.currency(org, d.currency);
    return this.db.$transaction(async (tx) => {
      const o = await tx.purchaseOrder.create({
        data: {
          ...d,
          currency,
          organizationId: org,
          orderDate: new Date(d.orderDate),
          deliveryDate: new Date(d.deliveryDate),
          items: items as unknown as Prisma.InputJsonValue,
          ...t,
        },
        include: { supplier: true },
      });
      if (d.requestId)
        await tx.purchaseRequest.update({
          where: { id: d.requestId },
          data: { status: 'CONVERTED', processedBy: actorEmail },
        });
      return o;
    });
  }
  async orderStatus(org: string, id: string, status: PurchaseOrderStatus) {
    const x = await this.db.purchaseOrder.findFirst({ where: { id, organizationId: org } });
    if (!x) throw new NotFoundException('Purchase order not found');
    const allowed: Record<string, string[]> = {
      DRAFT: ['ISSUED', 'CANCELLED'],
      ISSUED: ['CANCELLED'],
      PARTIALLY_RECEIVED: ['CANCELLED'],
      RECEIVED: ['CANCELLED'],
    };
    if (!allowed[x.status]?.includes(status))
      throw new BadRequestException('Invalid purchase order status transition');
    return this.db.purchaseOrder.update({ where: { id }, data: { status } });
  }
  async bills(org: string, q: Record<string, string>) {
    await this.markOverdue(org);
    return this.db.bill.findMany({
      where: this.filter(org, q),
      include: { supplier: true, purchaseOrder: true },
      orderBy: { createdAt: 'desc' },
    });
  }
  async createBill(org: string, actorEmail: string, d: BillDto) {
    await assertBranch(this.db, org, d.branchId);
    const supplier = await this.supplier(org, d.supplierId);
    if (d.dueDate && d.dueDate.slice(0, 10) < d.issueDate.slice(0, 10))
      throw new BadRequestException('Due date cannot be before issue date');
    // Preserve the due-date preview stored in an offline bill queue. API callers
    // that omit it still use the supplier's current payment terms.
    const dueDate = d.dueDate
      ? new Date(d.dueDate)
      : addPaymentTermDays(d.issueDate, supplier.paymentTermsDays);
    if (d.purchaseOrderId) {
      const o = await this.db.purchaseOrder.findFirst({
        where: {
          id: d.purchaseOrderId,
          organizationId: org,
          supplierId: d.supplierId,
          status: { in: ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED'] },
        },
      });
      if (!o) throw new BadRequestException('Purchase order is unavailable');
    }
    const items = await this.taxSnapshots(org, d.items, d.issueDate);
    const t = this.totals(items);
    const currency = await this.currency(org, d.currency);
    const bill = await this.db.$transaction(
      async (tx) => {
        if (d.purchaseOrderId) {
          const existingBill = await tx.bill.findFirst({
            where: { organizationId: org, purchaseOrderId: d.purchaseOrderId },
            select: { id: true },
          });
          if (existingBill)
            throw new BadRequestException(
              'A supplier bill has already been created for this purchase order',
            );
        }
        const b = await tx.bill.create({
          data: {
            ...d,
            createdBy: actorEmail,
            currency,
            organizationId: org,
            issueDate: new Date(d.issueDate),
            dueDate,
            items: items as unknown as Prisma.InputJsonValue,
            ...t,
          },
          include: { supplier: true },
        });
        if (d.purchaseOrderId)
          await tx.purchaseOrder.update({
            where: { id: d.purchaseOrderId },
            data: { status: 'BILLED' },
          });
        return b;
      },
      d.purchaseOrderId
        ? { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        : undefined,
    );
    await this.workflows?.executeEvent(org, 'BILL_CREATED', {
      entityType: 'BILL',
      entityId: bill.id,
      reference: bill.number,
      title: `Approve bill ${bill.number}`,
      amount: Number(bill.total),
    });
    return bill;
  }
  async orderToBill(
    org: string,
    actorEmail: string,
    id: string,
    d: { number?: string; issueDate: string; dueDate?: string },
  ) {
    const o = await this.db.purchaseOrder.findFirst({
      where: {
        id,
        organizationId: org,
        status: { in: ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED'] },
      },
    });
    if (!o) throw new BadRequestException('Purchase order is unavailable');
    const number = d.number || (await this.nextBillNumber(org));
    return this.createBill(org, actorEmail, {
      branchId: o.branchId ?? undefined,
      supplierId: o.supplierId,
      purchaseOrderId: o.id,
      number,
      issueDate: d.issueDate,
      dueDate: d.dueDate,
      currency: o.currency,
      items: (o.items as unknown as PurchaseLineDto[]).map((item) => {
        const billItem = { ...item };
        delete billItem.taxRateVersion;
        return billItem;
      }),
      notes: o.notes ?? undefined,
    });
  }
  async billStatus(org: string, id: string, status: BillStatus, actorEmail: string) {
    const x = await this.db.bill.findFirst({ where: { id, organizationId: org } });
    if (!x) throw new NotFoundException('Bill not found');
    if (x.paidAmount.gt(0) && ['DRAFT', 'PENDING_APPROVAL', 'VOID'].includes(status))
      throw new BadRequestException('A paid bill cannot move to that status');
    const allowed: Record<string, string[]> = {
      DRAFT: ['PENDING_APPROVAL', 'APPROVED', 'VOID'],
      PENDING_APPROVAL: ['APPROVED', 'DRAFT', 'VOID'],
      APPROVED: ['VOID'],
      OVERDUE: ['VOID'],
    };
    if (!allowed[x.status]?.includes(status))
      throw new BadRequestException('Invalid bill status transition');
    if (status === 'APPROVED')
      await assertMakerChecker(this.db, org, 'BILL', x.createdBy, actorEmail);
    return this.db.$transaction(async (tx) => {
      const bill = await tx.bill.update({
        where: { id },
        data: { status, ...(status === 'APPROVED' ? { approvedBy: actorEmail } : {}) },
      });
      if (status === 'APPROVED')
        await postAutomaticJournal(tx, {
          organizationId: org,
          number: `AUTO-BILL-${bill.id}`,
          journalDate: bill.issueDate,
          description: `Supplier bill ${bill.number}`,
          lines: [
            {
              accountCode: '5000',
              debit: bill.total.sub(bill.taxTotal),
              credit: 0,
              memo: 'Purchases',
            },
            { accountCode: '1150', debit: bill.taxTotal, credit: 0, memo: 'Tax receivable' },
            { accountCode: '2000', debit: 0, credit: bill.total, memo: 'Accounts payable' },
          ],
        });
      if (status === 'VOID')
        await reverseAutomaticJournal(tx, {
          organizationId: org,
          number: `AUTO-BILL-${bill.id}`,
          reversalNumber: `AUTO-REV-BILL-${bill.id}`,
          journalDate: new Date(),
          description: `Reverse supplier bill ${bill.number}`,
        });
      return bill;
    });
  }
  payments(org: string, q: Record<string, string>) {
    return this.db.supplierPayment.findMany({
      where: {
        organizationId: org,
        ...(q.search
          ? {
              OR: [
                { reference: { contains: q.search, mode: 'insensitive' } },
                { supplier: { displayName: { contains: q.search, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: { supplier: true, bill: true },
      orderBy: { paymentDate: 'desc' },
    });
  }
  async payables(org: string, q: Record<string, string>) {
    await this.markOverdue(org);
    const payableStatuses = ['APPROVED', 'PARTIALLY_PAID', 'OVERDUE'];
    return this.db.bill.findMany({
      where: {
        ...this.filter(org, { ...q, status: '' }),
        status: q.status && payableStatuses.includes(q.status)
          ? q.status as BillStatus
          : { in: payableStatuses as BillStatus[] },
        ...this.dueDateFilter(q.duePeriod),
      },
      include: { supplier: true },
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
  async createPayment(org: string, actorEmail: string, d: SupplierPaymentDto) {
    await assertBranch(this.db, org, d.branchId);
    return this.db.$transaction(async (tx) => {
      const b = await tx.bill.findFirst({
        where: {
          id: d.billId,
          organizationId: org,
          status: { in: ['APPROVED', 'PARTIALLY_PAID', 'OVERDUE'] },
        },
      });
      if (!b) throw new BadRequestException('Only an approved bill can be paid');
      assertDifferentActors(actorEmail, [
        { email: b.createdBy, duty: 'bill creator' },
        { email: b.approvedBy, duty: 'bill approver' },
      ]);
      const amount = new Prisma.Decimal(d.amount),
        out = b.total.sub(b.paidAmount);
      if (amount.gt(out)) throw new BadRequestException('Payment exceeds bill balance');
      if (d.bankAccountId)
        await this.postBank(
          tx,
          org,
          d.bankAccountId,
          d.paymentDate,
          `Supplier payment ${d.reference}`,
          d.reference,
          amount,
          'SUPPLIER_PAYMENT',
          'pending',
          b.currency,
        );
      const p = await tx.supplierPayment.create({
        data: {
          ...d,
          processedBy: actorEmail,
          organizationId: org,
          branchId: d.branchId ?? b.branchId,
          supplierId: b.supplierId,
          currency: b.currency,
          paymentDate: new Date(d.paymentDate),
          amount,
        },
      });
      if (d.bankAccountId)
        await tx.bankTransaction.updateMany({
          where: {
            organizationId: org,
            sourceType: 'SUPPLIER_PAYMENT',
            sourceId: null,
            reference: d.reference,
          },
          data: { sourceId: p.id },
        });
      const paid = b.paidAmount.add(amount);
      await tx.bill.update({
        where: { id: b.id },
        data: { paidAmount: paid, status: paid.gte(b.total) ? 'PAID' : 'PARTIALLY_PAID' },
      });
      await postAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-SUPPLIER-PAYMENT-${p.id}`,
        journalDate: p.paymentDate,
        description: `Supplier payment ${p.reference}`,
        lines: [
          { accountCode: '2000', debit: amount, credit: 0, memo: 'Accounts payable' },
          { accountCode: '1000', debit: 0, credit: amount, memo: p.method },
        ],
      });
      return p;
    });
  }
  async reversePayment(org: string, id: string) {
    return this.db.$transaction(async (tx) => {
      const p = await tx.supplierPayment.findFirst({
        where: { id, organizationId: org, reversedAt: null },
      });
      if (!p) throw new NotFoundException('Supplier payment not found');
      await reverseAutomaticJournal(tx, {
        organizationId: org,
        number: `AUTO-SUPPLIER-PAYMENT-${p.id}`,
        reversalNumber: `AUTO-REV-SUPPLIER-PAYMENT-${p.id}`,
        journalDate: new Date(),
        description: `Reverse supplier payment ${p.reference}`,
      });
      const b = await tx.bill.findUniqueOrThrow({ where: { id: p.billId } }),
        paid = b.paidAmount.sub(p.amount);
      await tx.supplierPayment.update({ where: { id }, data: { reversedAt: new Date() } });
      await tx.bill.update({
        where: { id: b.id },
        data: { paidAmount: paid, status: paid.gt(0) ? 'PARTIALLY_PAID' : 'APPROVED' },
      });
      const bt = await tx.bankTransaction.findFirst({
        where: {
          organizationId: org,
          sourceType: 'SUPPLIER_PAYMENT',
          sourceId: id,
          reversedAt: null,
        },
      });
      if (bt) {
        await tx.bankTransaction.update({ where: { id: bt.id }, data: { reversedAt: new Date() } });
        await this.recalc(tx, org, bt.bankAccountId);
      }
      return { reversed: true };
    });
  }
  expenses(org: string, q: Record<string, string>) {
    return this.db.expense.findMany({
      where: {
        organizationId: org,
        ...(q.status ? { status: q.status as never } : {}),
        ...(q.search
          ? {
              OR: [
                { reference: { contains: q.search, mode: 'insensitive' } },
                { merchant: { contains: q.search, mode: 'insensitive' } },
                { category: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        supplier: true,
        project: { select: { id: true, code: true, name: true } },
        taxRateSetting: { select: { id: true, name: true } },
      },
      orderBy: { expenseDate: 'desc' },
    });
  }
  async createExpense(org: string, actorEmail: string, d: ExpenseDto) {
    await assertBranch(this.db, org, d.branchId);
    if (d.supplierId) await this.supplier(org, d.supplierId);
    if (d.projectId && !(await this.db.project.findFirst({ where: { id: d.projectId, organizationId: org } })))
      throw new BadRequestException('Project does not belong to this organization');
    const currency = await this.currency(org, d.currency);
    if (d.projectId) {
      const baseCurrency = (await this.db.organization.findUniqueOrThrow({
        where: { id: org },
        select: { baseCurrency: true },
      })).baseCurrency;
      if (currency !== baseCurrency)
        throw new BadRequestException('Project expenses must use the organization base currency for variance reporting');
    }
    if (!d.taxRateId && d.taxRateVersion !== undefined)
      throw new BadRequestException('A tax rate version requires a selected tax rate');
    const taxRate = d.taxRateId
      ? (await this.applicableTaxRates(org, [d.taxRateId], d.expenseDate)).get(d.taxRateId)
      : undefined;
    if (d.taxRateId && !taxRate) throw new BadRequestException('Selected tax rate is unavailable');
    if (taxRate && d.taxRateVersion !== undefined && taxRate.version !== d.taxRateVersion)
      throw new BadRequestException(
        'Selected tax rate version is not effective on the expense date',
      );
    const amount = new Prisma.Decimal(d.amount);
    const taxAmount = taxRate
      ? amount
          .mul(taxRate.rate)
          .div(new Prisma.Decimal(100).add(taxRate.rate))
          .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)
      : new Prisma.Decimal(d.taxAmount ?? 0);
    if (taxRate && d.taxAmount !== undefined && !taxAmount.equals(d.taxAmount))
      throw new BadRequestException(
        'Expense tax is calculated from the tax-inclusive amount and selected rate',
      );
    if (taxAmount.gt(amount))
      throw new BadRequestException('Expense tax cannot exceed the tax-inclusive amount');
    const expense = await this.db.expense.create({
      data: {
        ...d,
        createdBy: actorEmail,
        currency,
        organizationId: org,
        expenseDate: new Date(d.expenseDate),
        amount,
        taxAmount,
        taxRateId: taxRate?.id ?? null,
        taxRateVersion: taxRate?.version ?? null,
        taxRate: taxRate?.rate ?? new Prisma.Decimal(0),
        taxName: taxRate?.name ?? (taxAmount.gt(0) ? 'Custom tax' : 'No tax'),
      },
    });
    await this.workflows?.executeEvent(org, 'EXPENSE_CREATED', {
      entityType: 'EXPENSE',
      entityId: expense.id,
      reference: expense.reference,
      title: `Approve expense ${expense.reference}`,
      amount: Number(expense.amount),
    });
    return expense;
  }
  projectOptions(org: string) {
    return this.db.project.findMany({
      where: { organizationId: org, status: { not: 'CANCELLED' } },
      select: { id: true, code: true, name: true },
      orderBy: { name: 'asc' },
    });
  }
  async expenseStatus(org: string, id: string, status: ExpenseStatus, actorEmail: string) {
    return this.db.$transaction(async (tx) => {
      const e = await tx.expense.findFirst({ where: { id, organizationId: org } });
      if (!e) throw new NotFoundException('Expense not found');
      const allowed: Record<string, string[]> = {
        PENDING: ['APPROVED', 'REJECTED'],
        APPROVED: ['VOID'],
      };
      if (!allowed[e.status]?.includes(status))
        throw new BadRequestException('Invalid expense status transition');
      if (status === 'APPROVED')
        await assertMakerChecker(tx, org, 'EXPENSE', e.createdBy, actorEmail);
      if (status === 'APPROVED' && e.bankAccountId)
        await this.postBank(
          tx,
          org,
          e.bankAccountId,
          e.expenseDate.toISOString(),
          `Expense: ${e.merchant}`,
          e.reference,
          e.amount,
          'EXPENSE',
          id,
          e.currency,
        );
      if (status === 'APPROVED') {
        const expenseAmount = e.amount.sub(e.taxAmount);
        await postAutomaticJournal(tx, {
          organizationId: org,
          number: `AUTO-EXPENSE-${e.id}`,
          journalDate: e.expenseDate,
          description: `Expense ${e.reference}: ${e.merchant}`,
          lines: [
            { accountCode: '5100', debit: expenseAmount, credit: 0, memo: e.category },
            { accountCode: '1150', debit: e.taxAmount, credit: 0, memo: 'Tax receivable' },
            {
              accountCode: e.bankAccountId ? '1000' : '2000',
              debit: 0,
              credit: e.amount,
              memo: e.bankAccountId ? 'Bank payment' : 'Accounts payable',
            },
          ],
        });
      }
      if (status === 'VOID') {
        await reverseAutomaticJournal(tx, {
          organizationId: org,
          number: `AUTO-EXPENSE-${e.id}`,
          reversalNumber: `AUTO-REV-EXPENSE-${e.id}`,
          journalDate: new Date(),
          description: `Reverse expense ${e.reference}`,
        });
        const bt = await tx.bankTransaction.findFirst({
          where: { organizationId: org, sourceType: 'EXPENSE', sourceId: id, reversedAt: null },
        });
        if (bt) {
          await tx.bankTransaction.update({
            where: { id: bt.id },
            data: { reversedAt: new Date() },
          });
          await this.recalc(tx, org, bt.bankAccountId);
        }
      }
      return tx.expense.update({
        where: { id },
        data: { status, ...(status === 'APPROVED' ? { approvedBy: actorEmail } : {}) },
      });
    });
  }
  private async postBank(
    tx: Prisma.TransactionClient,
    org: string,
    accountId: string,
    date: string,
    description: string,
    reference: string,
    amount: Prisma.Decimal,
    sourceType: string,
    sourceId: string,
    currency: string,
  ) {
    const a = await tx.bankAccount.findFirst({
      where: { id: accountId, organizationId: org, isActive: true },
    });
    if (!a) throw new BadRequestException('Bank account not found');
    if (a.currency !== currency)
      throw new BadRequestException('Bank account currency must match the document currency');
    await tx.bankTransaction.create({
      data: {
        organizationId: org,
        bankAccountId: accountId,
        transactionDate: new Date(date),
        description,
        reference,
        type: 'MONEY_OUT',
        amount,
        balanceAfter: a.currentBalance,
        sourceType,
        sourceId: sourceId === 'pending' ? undefined : sourceId,
      },
    });
    await this.recalc(tx, org, accountId);
  }
  private async recalc(tx: Prisma.TransactionClient, org: string, accountId: string) {
    const a = await tx.bankAccount.findFirstOrThrow({
        where: { id: accountId, organizationId: org },
      }),
      rows = await tx.bankTransaction.findMany({
        where: { organizationId: org, bankAccountId: accountId, reversedAt: null },
        orderBy: [{ transactionDate: 'asc' }, { createdAt: 'asc' }],
      });
    let balance = a.openingBalance;
    for (const r of rows) {
      balance = r.type === 'MONEY_IN' ? balance.add(r.amount) : balance.sub(r.amount);
      await tx.bankTransaction.update({ where: { id: r.id }, data: { balanceAfter: balance } });
    }
    await tx.bankAccount.update({ where: { id: accountId }, data: { currentBalance: balance } });
  }
}
