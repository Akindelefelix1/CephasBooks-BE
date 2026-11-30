import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { jest } from '@jest/globals';
import { OperationsService } from './operations.service.ts';

describe('OperationsService', () => {
  it('reports branch balances and consolidated totals from stock movements', async () => {
    const service = new OperationsService({
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'product-a',
            sku: 'A',
            name: 'Product A',
            type: 'PRODUCT',
            unit: 'unit',
            reorderLevel: new Prisma.Decimal(10),
            costPrice: new Prisma.Decimal(4),
          },
          {
            id: 'product-b',
            sku: 'B',
            name: 'Product B',
            type: 'PRODUCT',
            unit: 'unit',
            reorderLevel: new Prisma.Decimal(5),
            costPrice: new Prisma.Decimal(3),
          },
        ]),
      },
      branch: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'branch-a', code: 'LAG', name: 'Lagos', isActive: true,
            address: null, manager: null,
            warehouse: { id: 'warehouse-a', isDefault: true },
          },
          {
            id: 'branch-b', code: 'IBA', name: 'Ibadan', isActive: true,
            address: null, manager: null,
            warehouse: { id: 'warehouse-b', isDefault: false },
          },
        ]),
      },
      stockMovement: {
        groupBy: jest.fn().mockResolvedValue([
          { productId: 'product-a', warehouseId: 'warehouse-a', type: 'RECEIPT', _sum: { quantity: new Prisma.Decimal(100) } },
          { productId: 'product-a', warehouseId: 'warehouse-a', type: 'TRANSFER_OUT', _sum: { quantity: new Prisma.Decimal(20) } },
          { productId: 'product-a', warehouseId: 'warehouse-b', type: 'RECEIPT', _sum: { quantity: new Prisma.Decimal(50) } },
          { productId: 'product-a', warehouseId: 'warehouse-b', type: 'TRANSFER_IN', _sum: { quantity: new Prisma.Decimal(20) } },
          { productId: 'product-b', warehouseId: 'warehouse-a', type: 'RECEIPT', _sum: { quantity: new Prisma.Decimal(2) } },
        ]),
      },
    } as never);

    const report = await service.branchInventory('org-a');

    expect(report.products[0]?.locations.map((location) => location.quantity.toString())).toEqual([
      '80', '70',
    ]);
    expect(report.products[0]?.totalQuantity.toString()).toBe('150');
    expect(report.branches.map((branch) => [branch.lowStock, branch.outOfStock])).toEqual([
      [1, 0], [0, 1],
    ]);
  });

  it('values product stock using sale price', async () => {
    const service = new OperationsService({
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'product-a',
            type: 'PRODUCT',
            salePrice: new Prisma.Decimal(600),
            costPrice: new Prisma.Decimal(320),
          },
        ]),
      },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: 'product-a',
            type: 'RECEIPT',
            quantity: new Prisma.Decimal(32),
            unitCost: new Prisma.Decimal(320),
          },
        ]),
      },
    } as never);

    const [product] = await service.products('org-a', {});

    expect(product.stockQuantity.toString()).toBe('32');
    expect(product.stockValue.toString()).toBe('19200');
  });

  it('filters products by category and low stock', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'low-product',
        type: 'PRODUCT',
        category: 'Perfume',
        salePrice: new Prisma.Decimal(600),
        reorderLevel: new Prisma.Decimal(5),
      },
      {
        id: 'healthy-product',
        type: 'PRODUCT',
        category: 'Perfume',
        salePrice: new Prisma.Decimal(1000),
        reorderLevel: new Prisma.Decimal(5),
      },
    ]);
    const service = new OperationsService({
      product: { findMany },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          { productId: 'low-product', type: 'RECEIPT', quantity: new Prisma.Decimal(2) },
          { productId: 'healthy-product', type: 'RECEIPT', quantity: new Prisma.Decimal(10) },
        ]),
      },
    } as never);

    const products = await service.products('org-a', {
      status: 'low_stock',
      category: 'Perfume',
    });

    expect(products.map((product) => product.id)).toEqual(['low-product']);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({
          category: { equals: 'Perfume', mode: 'insensitive' },
        }),
      }),
    );
  });

  it('filters out-of-stock products and excludes services', async () => {
    const service = new OperationsService({
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'out-product',
            type: 'PRODUCT',
            salePrice: new Prisma.Decimal(600),
            reorderLevel: new Prisma.Decimal(5),
          },
          {
            id: 'service',
            type: 'SERVICE',
            salePrice: new Prisma.Decimal(1000),
            reorderLevel: new Prisma.Decimal(0),
          },
        ]),
      },
      stockMovement: { findMany: jest.fn().mockResolvedValue([]) },
    } as never);

    const products = await service.products('org-a', { status: 'out_of_stock' });

    expect(products.map((product) => product.id)).toEqual(['out-product']);
  });

  it('returns products in pages of 15 by default', async () => {
    const products = Array.from({ length: 37 }, (_, index) => ({
      id: `product-${index + 1}`,
      type: 'PRODUCT',
      salePrice: new Prisma.Decimal(100),
      reorderLevel: new Prisma.Decimal(5),
    }));
    const service = new OperationsService({
      product: { findMany: jest.fn().mockResolvedValue(products) },
      stockMovement: { findMany: jest.fn().mockResolvedValue([]) },
    } as never);

    const result = await service.productsPage('org-a', { page: '2' });

    expect(result.data).toHaveLength(15);
    expect(result.data[0].id).toBe('product-16');
    expect(result.meta).toEqual({ page: 2, limit: 15, total: 37, totalPages: 3 });
  });

  it('uses the organization default warehouse for a new product', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request.data));
    const tx = {
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-default' }) },
      product: { create },
    };
    const service = new OperationsService({
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-default' }) },
      $transaction: jest
        .fn()
        .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx)),
    } as never);

    await service.createProduct('org-a', {
      sku: 'SKU-DEFAULT',
      name: 'Defaulted product',
      type: 'PRODUCT',
      unit: 'unit',
      salePrice: 100,
      costPrice: 50,
      taxRate: 0,
      reorderLevel: 2,
      openingQuantity: 0,
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({ defaultWarehouseId: 'warehouse-default' }),
      }),
    );
  });

  it('makes an active warehouse the only organization default', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({ id: 'warehouse-b', isDefault: true });
    const tx = { warehouse: { updateMany, update } };
    const service = new OperationsService({
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-b', isActive: true }) },
      $transaction: jest
        .fn()
        .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx)),
    } as never);

    await service.makeDefaultWarehouse('org-a', 'warehouse-b');

    expect(updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', isDefault: true },
      data: { isDefault: false },
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'warehouse-b' },
      data: { isDefault: true },
    });
  });

  it('does not archive the default warehouse', async () => {
    const update = jest.fn();
    const service = new OperationsService({
      warehouse: {
        findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-a', isDefault: true }),
        update,
      },
    } as never);

    await expect(service.warehouseStatus('org-a', 'warehouse-a', false)).rejects.toThrow(
      'Choose another default warehouse before archiving this one',
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('totals inventory value using sale price', async () => {
    const service = new OperationsService({
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ baseCurrency: 'NGN' }),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'product-a',
            type: 'PRODUCT',
            salePrice: new Prisma.Decimal(1000),
            costPrice: new Prisma.Decimal(700),
            reorderLevel: new Prisma.Decimal(5),
          },
        ]),
      },
      warehouse: { count: jest.fn().mockResolvedValue(1) },
      project: { count: jest.fn().mockResolvedValue(0) },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: 'product-a',
            type: 'RECEIPT',
            quantity: new Prisma.Decimal(11),
            unitCost: new Prisma.Decimal(700),
          },
        ]),
      },
    } as never);

    const summary = await service.summary('org-a');

    expect(summary.inventoryValue.toString()).toBe('11000');
  });

  it('rejects opening stock for a service', async () => {
    const transaction = jest.fn();
    const service = new OperationsService({ $transaction: transaction } as never);
    await expect(
      service.createProduct('org-a', {
        sku: 'CONSULTING',
        name: 'Consulting',
        type: 'SERVICE',
        unit: 'hour',
        salePrice: 100,
        costPrice: 0,
        taxRate: 0,
        reorderLevel: 0,
        openingQuantity: 4,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects stock movements for services', async () => {
    const service = new OperationsService({
      product: { findFirst: jest.fn().mockResolvedValue({ id: 'product', type: 'SERVICE' }) },
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse' }) },
    } as never);
    await expect(
      service.createMovement('org-a', {
        productId: 'product',
        warehouseId: 'warehouse',
        type: 'RECEIPT',
        quantity: 1,
        unitCost: 10,
        movementDate: '2026-09-16',
        reference: 'MOV-1',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects transfers to the same warehouse before writing', async () => {
    const transaction = jest.fn();
    const service = new OperationsService({ $transaction: transaction } as never);
    await expect(
      service.transfer('org-a', {
        productId: 'product',
        fromWarehouseId: 'same',
        toWarehouseId: 'same',
        quantity: 2,
        unitCost: 5,
        movementDate: '2026-09-16',
        reference: 'TRF-1',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('prevents issuing more stock than the warehouse holds', async () => {
    const service = new OperationsService({
      product: { findFirst: jest.fn().mockResolvedValue({ id: 'product', type: 'PRODUCT' }) },
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse' }) },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: 'product',
            type: 'RECEIPT',
            quantity: new Prisma.Decimal(4),
            unitCost: new Prisma.Decimal(2),
          },
        ]),
      },
    } as never);
    await expect(
      service.createMovement('org-a', {
        productId: 'product',
        warehouseId: 'warehouse',
        type: 'ISSUE',
        quantity: 5,
        unitCost: 2,
        movementDate: '2026-09-16',
        reference: 'MOV-2',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('prevents archiving an item while stock remains on hand', async () => {
    const update = jest.fn();
    const service = new OperationsService({
      product: { findFirst: jest.fn().mockResolvedValue({ id: 'product' }), update },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: 'product',
            type: 'RECEIPT',
            quantity: new Prisma.Decimal(3),
            unitCost: new Prisma.Decimal(2),
          },
        ]),
      },
    } as never);
    await expect(service.productStatus('org-a', 'product', false)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('requires an archived product before permanent deletion', async () => {
    const remove = jest.fn();
    const service = new OperationsService({
      product: {
        findFirst: jest.fn().mockResolvedValue({ id: 'product', isActive: true }),
        delete: remove,
      },
    } as never);
    await expect(
      service.deleteProduct('org-a', 'product', {
        sub: 'user-a',
        email: 'owner@example.com',
        organizationId: 'org-a',
        role: 'OWNER',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(remove).not.toHaveBeenCalled();
  });

  it('protects archived products that have transaction history from deletion', async () => {
    const transaction = jest.fn();
    const service = new OperationsService({
      product: { findFirst: jest.fn().mockResolvedValue({ id: 'product', isActive: false }) },
      stockMovement: { count: jest.fn().mockResolvedValue(1) },
      stockAdjustment: { count: jest.fn().mockResolvedValue(0) },
      posSaleItem: { count: jest.fn().mockResolvedValue(0) },
      posReturn: { count: jest.fn().mockResolvedValue(0) },
      $transaction: transaction,
    } as never);
    await expect(
      service.deleteProduct('org-a', 'product', {
        sub: 'user-a',
        email: 'owner@example.com',
        organizationId: 'org-a',
        role: 'OWNER',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('records a restock movement and its actor in one transaction', async () => {
    const movement = {
      id: 'movement',
      quantity: new Prisma.Decimal(12),
      unitCost: new Prisma.Decimal(250),
      movementDate: new Date('2026-09-28'),
      warehouse: { id: 'warehouse', code: 'MAIN', name: 'Main warehouse' },
    };
    const createMovement = jest.fn().mockResolvedValue(movement);
    const createAudit = jest.fn().mockResolvedValue({});
    const tx = {
      stockMovement: { create: createMovement },
      auditLog: { create: createAudit },
      journal: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((input) => Promise.resolve(input.data)),
      },
      ledgerAccount: {
        upsert: jest.fn(),
        findMany: jest.fn().mockResolvedValue([
          { id: 'inventory-id', code: '1300' },
          { id: 'payable-id', code: '2000' },
        ]),
      },
    };
    const service = new OperationsService({
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'product',
          sku: 'SKU-1',
          name: 'Book',
          costPrice: new Prisma.Decimal(250),
          type: 'PRODUCT',
        }),
      },
      warehouse: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'warehouse', code: 'MAIN', name: 'Main warehouse' }),
      },
      $transaction: jest
        .fn()
        .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx)),
    } as never);

    await expect(
      service.restockProduct(
        'org-a',
        'product',
        {
          warehouseId: 'warehouse',
          quantity: 12,
          unitCost: 250,
          movementDate: '2026-09-28',
          reference: 'DELIVERY-42',
          notes: 'Supplier delivery',
        },
        {
          sub: 'user-a',
          email: 'stock@example.com',
          organizationId: 'org-a',
          role: 'ACCOUNTANT',
        },
      ),
    ).resolves.toEqual(movement);
    expect(createMovement).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          productId: 'product',
          warehouseId: 'warehouse',
          type: 'RECEIPT',
          quantity: 12,
          reference: 'DELIVERY-42',
        }),
      }),
    );
    expect(createAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({ action: 'RESTOCK', actorId: 'user-a' }),
      }),
    );
  });

  it('sets an exact available quantity through a traceable stock adjustment', async () => {
    const adjustmentCreate = jest.fn().mockResolvedValue({
      id: 'adjustment-a',
      reason: 'Available stock corrected from product edit',
    });
    const movementCreate = jest.fn().mockResolvedValue({});
    const tx = {
      product: {
        update: jest.fn().mockResolvedValue({
          id: 'product-a',
          sku: 'FABRIC-1',
          name: 'Fabric',
          type: 'PRODUCT',
          costPrice: new Prisma.Decimal(0),
        }),
      },
      stockMovement: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: 'product-a',
            warehouseId: 'warehouse-a',
            type: 'RECEIPT',
            quantity: new Prisma.Decimal(4000),
            unitCost: new Prisma.Decimal(0),
          },
        ]),
        create: movementCreate,
      },
      stockAdjustment: { create: adjustmentCreate },
    };
    const service = new OperationsService({
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'product-a',
          type: 'PRODUCT',
          allowFractionalSale: false,
        }),
      },
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-a' }) },
      $transaction: jest
        .fn()
        .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx)),
    } as never);

    await service.updateProduct('org-a', 'product-a', {
      sku: 'FABRIC-1',
      name: 'Fabric',
      type: 'PRODUCT',
      unit: 'yard',
      salePrice: 5000,
      costPrice: 0,
      taxRate: 0,
      reorderLevel: 20,
      allowFractionalSale: false,
      defaultWarehouseId: 'warehouse-a',
      availableQuantity: 25,
    });

    expect(adjustmentCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          productId: 'product-a',
          warehouseId: 'warehouse-a',
          quantityDelta: new Prisma.Decimal(-3975),
          status: 'APPROVED',
        }),
      }),
    );
    expect(movementCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest's asymmetric matcher is intentionally dynamic.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({ quantity: new Prisma.Decimal(-3975) }),
      }),
    );
  });

  it('only permits approval or void as draft adjustment transitions', async () => {
    const service = new OperationsService({
      stockAdjustment: {
        findFirst: jest.fn().mockResolvedValue({ id: 'adjustment', status: 'DRAFT' }),
      },
    } as never);
    await expect(
      service.adjustmentStatus('org-a', 'adjustment', 'DRAFT', 'approver@example.com'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not update a project from another organization', async () => {
    const update = jest.fn();
    const service = new OperationsService({
      project: { findFirst: jest.fn().mockResolvedValue(null), update },
    } as never);
    await expect(
      service.updateProject('org-a', 'project', {
        code: 'PRJ-1',
        name: 'Rollout',
        owner: 'Owner',
        startDate: '2026-09-16',
        budget: 100,
        revenue: 0,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
  });

  it('preserves revision history in the full tax-rate listing', async () => {
    const rates = [{ id: 'tax-rate', revisions: [{ id: 'revision' }] }];
    const service = new OperationsService({
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ countryCode: 'NG', taxJurisdiction: null }),
      },
      taxRate: { findMany: jest.fn().mockResolvedValue(rates) },
    } as never);

    await expect(service.taxRates('org-a', true)).resolves.toEqual(rates);
  });

  it('does not create an empty revision when a rate is updated on its start date', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const current = {
      id: 'tax-rate',
      countryCode: 'NG',
      jurisdiction: null,
      name: 'Standard VAT',
      rate: new Prisma.Decimal(7.5),
      description: null,
      isActive: true,
      isDefault: false,
      version: 1,
      effectiveFrom: new Date(`${today}T00:00:00.000Z`),
    };
    const revisionCreate = jest.fn();
    const tx = {
      $queryRaw: jest.fn(),
      taxRate: {
        findFirst: jest.fn().mockResolvedValue(current),
        update: jest.fn().mockResolvedValue({ ...current, version: 2 }),
      },
      taxRateRevision: { create: revisionCreate },
      auditLog: { create: jest.fn() },
    };
    const service = new OperationsService({
      $transaction: jest
        .fn()
        .mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx)),
    } as never);

    await service.updateTaxRate(
      'org-a',
      'tax-rate',
      { name: current.name, rate: 7.5, effectiveFrom: today, isDefault: false },
      { sub: 'user-a' } as never,
    );

    expect(revisionCreate).not.toHaveBeenCalled();
  });

  it('normalizes project dates and tasks before writing them with Prisma', async () => {
    const create = jest.fn().mockImplementation((request) => Promise.resolve(request));
    const service = new OperationsService({ project: { create } } as never);
    await service.createProject('org-a', {
      code: 'PRJ-2',
      name: 'Fabric supply',
      owner: 'Operations',
      startDate: '2026-09-16',
      endDate: '2026-09-18',
      budget: 5_000_000,
      revenue: 450_000,
    });
    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.startDate).toEqual(new Date('2026-09-16T00:00:00.000Z'));
    expect(data.endDate).toEqual(new Date('2026-09-18T00:00:00.000Z'));
    expect(data.tasks).toEqual([]);
  });

  it('creates a useful structured project plan', () => {
    const plan = new OperationsService({} as never).plan({
      name: 'Expansion',
      objective: 'Open a warehouse',
    });
    expect(plan.tasks).toHaveLength(5);
    expect(plan.risks.length).toBeGreaterThan(0);
  });
});
