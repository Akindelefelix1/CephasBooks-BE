import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '../../common/decorators/current-user.decorator.ts';
import type {
  InviteOrganizationUserDto,
  UpdateOrganizationDto,
  UpdateOrganizationUserDto,
} from './dto/update-organization.dto.ts';
import { PrismaService } from '../../database/prisma.service.ts';
import { MailService } from '../mail/mail.service.ts';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { isISO4217CurrencyCode } from 'class-validator';

const STEP_ORDER = ['business', 'financial', 'structure', 'tax', 'team'] as const;
type StepName = (typeof STEP_ORDER)[number];

const COUNTRY_CODES: Record<string, string> = {
  Nigeria: 'NG',
  Ghana: 'GH',
  Kenya: 'KE',
  'South Africa': 'ZA',
};

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail?: MailService,
  ) {}

  async requestDeletionCode(actor: AuthUser) {
    const [organization, owner] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: actor.organizationId },
        select: { name: true, deletionCodeSentAt: true },
      }),
      this.prisma.user.findUniqueOrThrow({
        where: { id: actor.sub },
        select: { email: true },
      }),
    ]);
    if (
      organization.deletionCodeSentAt &&
      Date.now() - organization.deletionCodeSentAt.getTime() < 60_000
    ) {
      throw new HttpException(
        'Please wait before requesting another deletion code',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const code = randomInt(100000, 1000000).toString();
    const now = new Date();
    if (!this.mail)
      throw new ServiceUnavailableException(
        'Email delivery is unavailable; please try again later',
      );
    await this.prisma.organization.update({
      where: { id: actor.organizationId },
      data: {
        deletionCodeHash: this.hashToken(code),
        deletionCodeExpiresAt: new Date(now.getTime() + 10 * 60_000),
        deletionCodeSentAt: now,
        deletionCodeAttempts: 0,
      },
    });
    try {
      await this.mail.send({
        to: owner.email,
        subject: `Confirm deletion of ${organization.name}`,
        html: `<main style="max-width:600px;margin:auto;padding:32px;font-family:Arial,sans-serif;color:#172033"><h1>Delete ${this.escapeHtml(organization.name)}?</h1><p>Use this one-time verification code to permanently delete the organisation and all of its data:</p><p style="padding:16px;background:#fef2f2;border-radius:8px;font-size:28px;letter-spacing:6px;text-align:center"><strong>${code}</strong></p><p>This code expires in 10 minutes. If you did not request this, do not share the code.</p></main>`,
      });
    } catch {
      await this.prisma.organization.updateMany({
        where: { id: actor.organizationId, deletionCodeHash: this.hashToken(code) },
        data: {
          deletionCodeHash: null,
          deletionCodeExpiresAt: null,
          deletionCodeSentAt: null,
          deletionCodeAttempts: 0,
        },
      });
      throw new ServiceUnavailableException(
        'The deletion code could not be delivered; please try again',
      );
    }
    return { message: 'A deletion code has been sent to the registered email', expiresIn: 600 };
  }

  async deleteOrganization(actor: AuthUser, code: string) {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: actor.organizationId },
      select: {
        deletionCodeHash: true,
        deletionCodeExpiresAt: true,
        deletionCodeAttempts: true,
      },
    });
    if (
      organization.deletionCodeHash !== this.hashToken(code) ||
      !organization.deletionCodeExpiresAt ||
      organization.deletionCodeExpiresAt <= new Date()
    ) {
      const attempts = organization.deletionCodeAttempts + 1;
      await this.prisma.organization.update({
        where: { id: actor.organizationId },
        data:
          attempts >= 5
            ? {
                deletionCodeHash: null,
                deletionCodeExpiresAt: null,
                deletionCodeAttempts: attempts,
              }
            : { deletionCodeAttempts: attempts },
      });
      throw new UnauthorizedException('The deletion code is invalid or has expired');
    }

    await this.prisma.$transaction(async (tx) => {
      const organizationId = actor.organizationId;
      const memberships = await tx.membership.findMany({
        where: { organizationId },
        select: { userId: true },
      });
      const userIds = memberships.map(({ userId }) => userId);

      await tx.auditLog.deleteMany({ where: { organizationId } });
      await tx.posReturn.deleteMany({ where: { organizationId } });
      await tx.posSale.deleteMany({ where: { organizationId } });
      await tx.posShift.deleteMany({ where: { organizationId } });
      await tx.posRegister.deleteMany({ where: { organizationId } });
      await tx.posIdempotencyKey.deleteMany({ where: { organizationId } });
      await tx.posAuditLog.deleteMany({ where: { organizationId } });
      await tx.stockMovement.deleteMany({ where: { organizationId } });
      await tx.stockAdjustment.deleteMany({ where: { organizationId } });
      await tx.product.deleteMany({ where: { organizationId } });
      await tx.warehouse.deleteMany({ where: { organizationId } });
      await tx.paymentReceived.deleteMany({ where: { organizationId } });
      await tx.creditNote.deleteMany({ where: { organizationId } });
      await tx.quotation.deleteMany({ where: { organizationId } });
      await tx.invoice.deleteMany({ where: { organizationId } });
      await tx.customer.deleteMany({ where: { organizationId } });
      await tx.supplierPayment.deleteMany({ where: { organizationId } });
      await tx.bill.deleteMany({ where: { organizationId } });
      await tx.purchaseOrder.deleteMany({ where: { organizationId } });
      await tx.expense.deleteMany({ where: { organizationId } });
      await tx.purchaseRequest.deleteMany({ where: { organizationId } });
      await tx.supplier.deleteMany({ where: { organizationId } });
      await tx.bankTransaction.deleteMany({ where: { organizationId } });
      await tx.bankAccount.deleteMany({ where: { organizationId } });
      await tx.ledgerAccount.deleteMany({ where: { organizationId } });
      await tx.assetDepreciationEntry.deleteMany({ where: { organizationId } });
      await tx.journal.deleteMany({ where: { organizationId } });
      await tx.financeRecord.deleteMany({ where: { organizationId } });
      await tx.project.deleteMany({ where: { organizationId } });
      await tx.organization.delete({ where: { id: organizationId } });

      if (userIds.length) {
        await tx.user.deleteMany({
          where: { id: { in: userIds }, memberships: { none: {} } },
        });
      }
    });
    return { deleted: true };
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  async admin(organizationId: string) {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: {
        id: true,
        name: true,
        baseCurrency: true,
        countryCode: true,
        onboardingData: true,
        updatedAt: true,
      },
    });
    const root = this.asObject(organization.onboardingData);
    const adminSettings = this.asObject(root.admin as Prisma.JsonValue);
    const branchSettings = this.asObject(adminSettings.branches as Prisma.JsonValue);
    const savedBranchItems = Array.isArray(branchSettings.items)
      ? branchSettings.items.map((item) => this.asObject(item as Prisma.JsonValue))
      : [];
    const savedBranchIds = new Set(savedBranchItems.map((item) => item.id).filter((id): id is string => typeof id === 'string'));
    const savedBranchKeys = new Set(savedBranchItems.map((item) =>
      `${String(item.name ?? '').trim().toLowerCase()}\u0000${String(item.address ?? '').trim().toLowerCase()}`,
    ));
    // Surface operational branches created before settings synchronization existed.
    // This is a read-only projection; the next branch settings save persists it.
    const operationalBranches = await this.prisma.branch.findMany({
      where: { organizationId },
      select: { id: true, name: true, address: true, manager: true, isActive: true },
      orderBy: { name: 'asc' },
    });
    const operationalById = new Map(operationalBranches.map((branch) => [branch.id, branch]));
    const operationalByKey = new Map(operationalBranches.map((branch) => [
      `${branch.name.trim().toLowerCase()}\u0000${(branch.address ?? '').trim().toLowerCase()}`,
      branch,
    ]));
    const enrichedSavedBranches = savedBranchItems.map((item) => {
      if (Object.prototype.hasOwnProperty.call(item, 'stockManager')) return item;
      const key = `${String(item.name ?? '').trim().toLowerCase()}\u0000${String(item.address ?? '').trim().toLowerCase()}`;
      const operational = typeof item.id === 'string' ? operationalById.get(item.id) : undefined;
      const matching = operational ?? operationalByKey.get(key);
      return matching ? { ...item, stockManager: matching.manager ?? '' } : item;
    });
    const branchItems = [
      ...enrichedSavedBranches,
      ...operationalBranches
        .filter((branch) =>
          !savedBranchIds.has(branch.id) &&
          !savedBranchKeys.has(`${branch.name.trim().toLowerCase()}\u0000${(branch.address ?? '').trim().toLowerCase()}`),
        )
        .map((branch) => ({
          id: branch.id,
          name: branch.name,
          address: branch.address ?? '',
          status: branch.isActive ? 'Active' : 'Inactive',
          regionId: null,
          managerIds: [],
          stockManager: branch.manager ?? '',
        })),
    ];
    return {
      organization: {
        id: organization.id,
        name: organization.name,
        baseCurrency: organization.baseCurrency,
        countryCode: organization.countryCode,
        updatedAt: organization.updatedAt,
      },
      settings: {
        ...adminSettings,
        branches: { ...branchSettings, items: branchItems },
        preferences: {
          ...this.asObject(adminSettings.preferences as Prisma.JsonValue),
          ...this.asObject(root.financial as Prisma.JsonValue),
        },
      },
    };
  }

  async updateOrganization(actor: AuthUser, dto: UpdateOrganizationDto) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.organization.findUniqueOrThrow({
        where: { id: actor.organizationId },
        select: { baseCurrency: true },
      });
      if (dto.baseCurrency && dto.baseCurrency !== current.baseCurrency)
        throw new BadRequestException(
          'Change the default currency through Currency management so exchange rates stay synchronized',
        );
      const organization = await tx.organization.update({
        where: { id: actor.organizationId },
        data: dto,
      });
      await this.recordActivity(
        tx,
        actor,
        'ORGANIZATION_UPDATED',
        'Organization',
        organization.id,
        'Organisation settings updated',
        'Core organisation details were updated.',
      );
      return organization;
    });
  }

  async updateSection(actor: AuthUser, section: string, data: Record<string, unknown>) {
    const allowed = [
      'profile',
      'branches',
      'currencies',
      'security',
      'integrations',
      'preferences',
    ];
    if (!allowed.includes(section))
      throw new BadRequestException('Unknown organisation settings section');
    await this.validateSection(actor.organizationId, section, data);
    return this.prisma.$transaction(async (tx) => {
      const organization = await tx.organization.findUniqueOrThrow({
        where: { id: actor.organizationId },
        select: { onboardingData: true },
      });
      const root = this.asObject(organization.onboardingData);
      const admin = this.asObject(root.admin as Prisma.JsonValue);
      const previousPreferences = this.asObject(admin.preferences as Prisma.JsonValue);
      const sectionData: Record<string, unknown> = section === 'branches'
        ? await this.syncStockBranches(tx, actor.organizationId, data)
        : data;
      const updated = await tx.organization.update({
        where: { id: actor.organizationId },
        data: {
          ...(section === 'currencies' && typeof sectionData.defaultCurrency === 'string'
            ? { baseCurrency: sectionData.defaultCurrency }
            : {}),
          onboardingData: {
            ...root,
            ...(section === 'preferences'
              ? { financial: { ...this.asObject(root.financial as Prisma.JsonValue), ...sectionData } }
              : section === 'currencies' && typeof sectionData.defaultCurrency === 'string'
                ? { financial: { ...this.asObject(root.financial as Prisma.JsonValue), baseCurrency: sectionData.defaultCurrency } }
              : {}),
            admin: {
              ...admin,
              [section]: section === 'preferences' ? { ...previousPreferences, ...sectionData } : sectionData,
            },
          } as Prisma.InputJsonObject,
        },
        select: { updatedAt: true },
      });
      const label = section.charAt(0).toUpperCase() + section.slice(1);
      await this.recordActivity(
        tx,
        actor,
        `${section.toUpperCase()}_UPDATED`,
        'OrganizationSettings',
        actor.organizationId,
        `${label} settings updated`,
        `${label} configuration was changed by ${actor.email}.`,
      );
      return { section, data: sectionData, updatedAt: updated.updatedAt };
    });
  }

  private async syncStockBranches(
    tx: Prisma.TransactionClient,
    organizationId: string,
    settings: Record<string, unknown>,
  ) {
    const items = Array.isArray(settings.items)
      ? settings.items.map((item) => ({ ...(item as Record<string, unknown>) }))
      : [];
    const branches = await tx.branch.findMany({
      where: { organizationId },
      include: { warehouse: true },
    });
    const managerIds = [...new Set(items.flatMap((item) =>
      Array.isArray(item.managerIds)
        ? item.managerIds.filter((id): id is string => typeof id === 'string')
        : [],
    ))];
    const managers = managerIds.length
      ? await tx.membership.findMany({
          where: { organizationId, id: { in: managerIds }, user: { isActive: true } },
          select: { id: true, user: { select: { firstName: true, lastName: true, email: true } } },
        })
      : [];
    const managerNames = new Map(managers.map((membership) => [
      membership.id,
      [membership.user.firstName, membership.user.lastName].filter(Boolean).join(' ') || membership.user.email,
    ]));
    let hasDefaultWarehouse = branches.some((branch) => branch.warehouse?.isDefault);

    for (const item of items) {
      if (typeof item.id !== 'string' || typeof item.name !== 'string') continue;
      const name = item.name.trim();
      const address = typeof item.address === 'string' ? item.address.trim() : null;
      const isActive = item.status !== 'Inactive';
      const assignedManagers = Array.isArray(item.managerIds)
        ? item.managerIds.map(String).map((id) => managerNames.get(id)).filter(Boolean).join(', ')
        : '';
      // Inventory managers are free-form operational assignments, while managerIds
      // refer to organization memberships. Preserve the former when no members are assigned.
      const manager = assignedManagers ||
        (typeof item.stockManager === 'string' && item.stockManager.trim()
          ? item.stockManager.trim()
          : null);
      const normalizedName = name.toLowerCase();
      const normalizedAddress = (address ?? '').toLowerCase();
      const current = branches.find((branch) => branch.id === item.id) ?? branches.find((branch) =>
        branch.name.trim().toLowerCase() === normalizedName &&
        (branch.address ?? '').trim().toLowerCase() === normalizedAddress,
      );

      if (current?.isActive && !isActive && current.warehouse) {
        if (current.warehouse.isDefault)
          throw new BadRequestException('Choose another default stock location before marking this branch inactive');
        const movements = await tx.stockMovement.findMany({
          where: { organizationId, warehouseId: current.warehouse.id },
          select: { productId: true, type: true, quantity: true },
        });
        const balances = new Map<string, Prisma.Decimal>();
        for (const movement of movements) {
          const quantity = ['ISSUE', 'TRANSFER_OUT'].includes(movement.type)
            ? movement.quantity.neg()
            : movement.quantity;
          balances.set(
            movement.productId,
            (balances.get(movement.productId) ?? new Prisma.Decimal(0)).add(quantity),
          );
        }
        if ([...balances.values()].some((quantity) => !quantity.isZero()))
          throw new BadRequestException('Move remaining stock before marking this branch inactive');
      }

      const code = current?.code ?? `B-${item.id.replaceAll('-', '').toUpperCase()}`;
      const branch = current
        ? await tx.branch.update({
            where: { id: current.id },
            data: { code, name, address, manager, isActive },
          })
        : await tx.branch.create({
            data: { id: item.id, organizationId, code, name, address, manager, isActive },
          });
      const isDefault = current?.warehouse?.isDefault ?? (!hasDefaultWarehouse && isActive);
      const warehouse = current?.warehouse
        ? await tx.warehouse.update({
            where: { id: current.warehouse.id },
            data: { code: current.warehouse.code, name, address, manager, isActive },
          })
        : await tx.warehouse.create({
            data: {
              organizationId,
              branchId: branch.id,
              code,
              name,
              address,
              manager,
              isActive,
              isDefault,
            },
          });
      if (warehouse.isDefault) hasDefaultWarehouse = true;
      item.id = branch.id;
      branches.push({ ...branch, warehouse });
    }

    return { ...settings, items };
  }

  users(organizationId: string) {
    return this.prisma.membership.findMany({
      where: { organizationId },
      select: {
        id: true,
        role: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            address: true,
            isActive: true,
            verifiedAt: true,
            invitationAcceptedAt: true,
            mustChangePassword: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async inviteUser(actor: AuthUser, dto: InviteOrganizationUserDto) {
    const email = dto.email.trim().toLowerCase();
    if (dto.role === 'OWNER')
      throw new BadRequestException('Ownership cannot be assigned from user management');
    const existing = await this.prisma.user.findUnique({
      where: { email },
      include: { memberships: true },
    });
    if (existing?.memberships.some((item) => item.organizationId === actor.organizationId))
      throw new ConflictException('This user already belongs to the organisation');
    if (existing?.memberships.length)
      throw new ConflictException(
        'This email belongs to another organisation. Use a unique work email for this staff member.',
      );
    if (existing && (!existing.verifiedAt || !existing.isActive))
      throw new BadRequestException('The user account must be verified and active first');
    const temporaryPassword = existing ? null : this.temporaryPassword();
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: actor.organizationId },
      select: { name: true },
    });
    const membership = await this.prisma.$transaction(async (tx) => {
      const user = existing
        ? await tx.user.update({
            where: { id: existing.id },
            data: {
              firstName: dto.firstName?.trim() || undefined,
              lastName: dto.lastName?.trim() || undefined,
              phone: dto.phone?.trim() || undefined,
              address: dto.address?.trim() || undefined,
            },
          })
        : await tx.user.create({
            data: {
              email,
              passwordHash: await argon2.hash(temporaryPassword!),
              firstName: dto.firstName?.trim() || null,
              lastName: dto.lastName?.trim() || null,
              phone: dto.phone?.trim() || null,
              address: dto.address?.trim() || null,
              verifiedAt: new Date(),
              mustChangePassword: true,
            },
          });
      const membership = await tx.membership.create({
        data: {
          userId: user.id,
          organizationId: actor.organizationId,
          role: dto.role,
        },
        select: {
          id: true,
          role: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              address: true,
              isActive: true,
              verifiedAt: true,
              invitationAcceptedAt: true,
              mustChangePassword: true,
            },
          },
        },
      });
      await this.recordActivity(
        tx,
        actor,
        'USER_INVITED',
        'Membership',
        membership.id,
        'Team member invited',
        `${email} was invited as ${dto.role.toLowerCase()}.`,
      );
      return membership;
    });
    try {
      const appUrl = (process.env.FRONTEND_URL ?? 'https://cephas-books.onrender.com').replace(
        /\/+$/,
        '',
      );
      const loginUrl = `${appUrl}/login?email=${encodeURIComponent(email)}`;
      await this.mail?.send({
        to: email,
        subject: `You have been invited to ${organization.name} on Cephas Books`,
        html: `<main style="max-width:600px;margin:auto;padding:32px;font-family:Arial,sans-serif;color:#172033"><h1>Welcome to ${this.escapeHtml(organization.name)}</h1><p>${this.escapeHtml(dto.firstName || 'Hello')}, your staff access has been created.</p>${temporaryPassword ? `<p>Sign in with <strong>${this.escapeHtml(email)}</strong> and this temporary password:</p><p style="padding:16px;background:#f1f5f9;border-radius:8px;font-size:18px"><strong>${this.escapeHtml(temporaryPassword)}</strong></p><p>Change this password immediately after signing in.</p>` : '<p>Your existing Cephas Books account now has access to this organisation.</p>'}<p style="margin-top:24px"><a href="${this.escapeHtml(loginUrl)}" style="display:inline-block;padding:12px 20px;background:#172033;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700">Sign in to Cephas Books</a></p><p style="font-size:13px;color:#64748b">Or open: <a href="${this.escapeHtml(loginUrl)}">${this.escapeHtml(loginUrl)}</a></p></main>`,
      });
    } catch {
      // Do not leave an inaccessible staff account behind when credential delivery fails.
      await this.prisma.$transaction(async (tx) => {
        await tx.auditLog.deleteMany({
          where: { organizationId: actor.organizationId, entityId: membership.id },
        });
        await tx.appNotification.deleteMany({
          where: { organizationId: actor.organizationId, relatedId: membership.id },
        });
        await tx.membership.delete({ where: { id: membership.id } });
        if (temporaryPassword) await tx.user.delete({ where: { id: membership.user.id } });
      });
      throw new ServiceUnavailableException(
        'The invitation email could not be delivered. No staff account was created; please try again.',
      );
    }
    return membership;
  }

  private temporaryPassword() {
    return `Cb!7${randomBytes(9).toString('base64url')}`;
  }

  private escapeHtml(value: string) {
    return value.replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
    );
  }

  async updateUser(actor: AuthUser, id: string, dto: UpdateOrganizationUserDto) {
    const membership = await this.prisma.membership.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: { user: true },
    });
    if (!membership) throw new NotFoundException('Organisation user not found');
    if (membership.role === 'OWNER')
      throw new BadRequestException('The organisation owner access cannot be changed');
    if (dto.role === 'OWNER')
      throw new BadRequestException('Ownership cannot be assigned from user management');
    if (
      !dto.role &&
      typeof dto.isActive !== 'boolean' &&
      dto.firstName === undefined &&
      dto.lastName === undefined &&
      dto.phone === undefined &&
      dto.address === undefined
    )
      throw new BadRequestException('Provide a role or account status to update');
    if (membership.userId === actor.sub && dto.isActive === false)
      throw new BadRequestException('You cannot deactivate your own account');
    if (dto.isActive === false) {
      const membershipCount = await this.prisma.membership.count({
        where: { userId: membership.userId },
      });
      if (membershipCount > 1)
        throw new BadRequestException(
          'This user belongs to more than one organisation and cannot be globally deactivated here',
        );
    }
    return this.prisma.$transaction(async (tx) => {
      if (dto.role)
        await tx.membership.update({
          where: { id },
          data: {
            role: dto.role,
          },
        });
      if (
        dto.firstName !== undefined ||
        dto.lastName !== undefined ||
        dto.phone !== undefined ||
        dto.address !== undefined
      )
        await tx.user.update({
          where: { id: membership.userId },
          data: {
            firstName: dto.firstName !== undefined ? dto.firstName.trim() || null : undefined,
            lastName: dto.lastName !== undefined ? dto.lastName.trim() || null : undefined,
            phone: dto.phone !== undefined ? dto.phone.trim() || null : undefined,
            address: dto.address !== undefined ? dto.address.trim() || null : undefined,
          },
        });
      if (typeof dto.isActive === 'boolean')
        await tx.user.update({
          where: { id: membership.userId },
          data: { isActive: dto.isActive },
        });
      if (dto.isActive === false || dto.role)
        await tx.session.updateMany({
          where: { userId: membership.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      await this.recordActivity(
        tx,
        actor,
        'USER_ACCESS_UPDATED',
        'Membership',
        id,
        'User access updated',
        `${membership.user.email} access or role was updated.`,
      );
      return tx.membership.findUniqueOrThrow({
        where: { id },
        select: {
          id: true,
          role: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              address: true,
              isActive: true,
              verifiedAt: true,
            },
          },
        },
      });
    });
  }

  async deleteUser(actor: AuthUser, id: string) {
    const membership = await this.prisma.membership.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: { user: true },
    });
    if (!membership) throw new NotFoundException('Organisation user not found');
    if (membership.role === 'OWNER')
      throw new BadRequestException('The organisation owner cannot be removed');
    if (membership.userId === actor.sub)
      throw new BadRequestException('You cannot remove your own account');

    await this.prisma.$transaction(async (tx) => {
      await this.recordActivity(
        tx,
        actor,
        'USER_REMOVED',
        'Membership',
        membership.id,
        'User removed',
        `${membership.user.email} was removed from the organisation.`,
      );
      await tx.membership.delete({ where: { id: membership.id } });
      const remainingMemberships = await tx.membership.count({
        where: { userId: membership.userId },
      });
      if (remainingMemberships === 0) {
        await tx.user.delete({ where: { id: membership.userId } });
      } else {
        await tx.session.updateMany({
          where: { userId: membership.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    });
    return { deleted: true as const };
  }

  auditLogs(organizationId: string, search?: string) {
    return this.prisma.auditLog.findMany({
      where: {
        organizationId,
        ...(search
          ? {
              OR: [
                { action: { contains: search, mode: 'insensitive' as const } },
                { entityType: { contains: search, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      include: { actor: { select: { email: true, firstName: true, lastName: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async locationActivity(organizationId: string, type: string, id: string, kind = 'transactions') {
    const allowedTypes = ['state', 'region', 'branch'];
    const allowedKinds = ['transactions', 'sales', 'customers', 'purchases', 'invoices'];
    if (!allowedTypes.includes(type)) throw new BadRequestException('Unknown location level');
    if (!allowedKinds.includes(kind)) throw new BadRequestException('Unknown activity type');

    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { onboardingData: true },
    });
    const root = this.asObject(organization.onboardingData);
    const admin = this.asObject(root.admin as Prisma.JsonValue);
    const hierarchy = this.asObject(admin.branches as Prisma.JsonValue);
    const hierarchyConfig = this.asObject(hierarchy.hierarchy as Prisma.JsonValue);
    const hierarchyLevels = hierarchyConfig.levels === 2 ? 2 : 3;
    const states = Array.isArray(hierarchy.states)
      ? (hierarchy.states as Array<Record<string, unknown>>)
      : [];
    const regions = Array.isArray(hierarchy.regions)
      ? (hierarchy.regions as Array<Record<string, unknown>>)
      : [];
    const branches = Array.isArray(hierarchy.items)
      ? (hierarchy.items as Array<Record<string, unknown>>)
      : [];
    const exists =
      type === 'state'
        ? states.some((item) => item.id === id)
        : type === 'region'
          ? regions.some((item) => item.id === id)
          : branches.some((item) => item.id === id);
    if (!exists) throw new NotFoundException('Organisation location not found');
    const regionIds =
      type === 'state'
        ? hierarchyLevels === 2
          ? [id]
          : regions.filter((item) => item.stateId === id).map((item) => String(item.id))
        : type === 'region'
          ? [id]
          : [];
    const branchIds =
      type === 'branch'
        ? [id]
        : branches
            .filter((item) => regionIds.includes(String(item.regionId)))
            .map((item) => String(item.id));
    const where = { organizationId, branchId: { in: branchIds } };
    let rows: Array<Record<string, unknown>> = [];
    if (kind === 'transactions') {
      const data = await this.prisma.bankTransaction.findMany({
        where,
        select: {
          id: true,
          description: true,
          amount: true,
          type: true,
          transactionDate: true,
          branchId: true,
        },
        orderBy: { transactionDate: 'desc' },
        take: 100,
      });
      rows = data.map((item) => ({
        ...item,
        amount: item.amount.toString(),
        date: item.transactionDate,
      }));
    } else if (kind === 'sales') {
      const data = await this.prisma.posSale.findMany({
        where,
        select: {
          id: true,
          receiptNumber: true,
          total: true,
          status: true,
          createdAt: true,
          branchId: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      rows = data.map((item) => ({
        ...item,
        label: item.receiptNumber,
        amount: item.total.toString(),
        date: item.createdAt,
      }));
    } else if (kind === 'customers') {
      const data = await this.prisma.customer.findMany({
        where,
        select: {
          id: true,
          displayName: true,
          companyName: true,
          email: true,
          isActive: true,
          createdAt: true,
          branchId: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      rows = data.map((item) => ({ ...item, label: item.displayName, date: item.createdAt }));
    } else if (kind === 'purchases') {
      const [orders, expenses] = await Promise.all([
        this.prisma.purchaseOrder.findMany({
          where,
          select: {
            id: true,
            number: true,
            total: true,
            status: true,
            orderDate: true,
            branchId: true,
          },
          orderBy: { orderDate: 'desc' },
          take: 50,
        }),
        this.prisma.expense.findMany({
          where,
          select: {
            id: true,
            reference: true,
            merchant: true,
            amount: true,
            status: true,
            expenseDate: true,
            branchId: true,
          },
          orderBy: { expenseDate: 'desc' },
          take: 50,
        }),
      ]);
      rows = [
        ...orders.map((item) => ({
          ...item,
          label: item.number,
          amount: item.total.toString(),
          date: item.orderDate,
          recordType: 'Purchase order',
        })),
        ...expenses.map((item) => ({
          ...item,
          label: item.reference,
          amount: item.amount.toString(),
          date: item.expenseDate,
          recordType: 'Expense',
        })),
      ]
        .sort((a, b) => new Date(String(b.date)).getTime() - new Date(String(a.date)).getTime())
        .slice(0, 100);
    } else {
      const data = await this.prisma.invoice.findMany({
        where,
        select: {
          id: true,
          number: true,
          total: true,
          status: true,
          issueDate: true,
          branchId: true,
        },
        orderBy: { issueDate: 'desc' },
        take: 100,
      });
      rows = data.map((item) => ({
        ...item,
        label: item.number,
        amount: item.total.toString(),
        date: item.issueDate,
      }));
    }
    return { kind, branchIds, total: rows.length, data: rows };
  }

  private async recordActivity(
    tx: Prisma.TransactionClient,
    actor: AuthUser,
    action: string,
    entityType: string,
    entityId: string,
    title: string,
    message: string,
  ) {
    await tx.auditLog.create({
      data: {
        organizationId: actor.organizationId,
        actorId: actor.sub,
        action,
        entityType,
        entityId,
        metadata: { email: actor.email },
      },
    });
    await tx.appNotification.create({
      data: {
        organizationId: actor.organizationId,
        title,
        message,
        category: 'SYSTEM',
        relatedType: entityType,
        relatedId: entityId,
      },
    });
  }

  private async validateSection(
    organizationId: string,
    section: string,
    data: Record<string, unknown>,
  ) {
    const payloadLimit = section === 'profile' && typeof data.logoUrl === 'string' ? 800_000 : 100_000;
    if (JSON.stringify(data).length > payloadLimit)
      throw new BadRequestException('Organisation settings payload is too large');
    const items = data.items;
    if (section === 'branches' || section === 'currencies' || section === 'integrations') {
      if (!Array.isArray(items)) throw new BadRequestException('Settings items must be an array');
      if (section !== 'currencies' && items.length > 100)
        throw new BadRequestException('A maximum of 100 items is supported');
    }
    if (section === 'currencies' && Array.isArray(items)) {
      const currencies = items.map((item) => item as Record<string, unknown>);
      const currencyCode = (value: unknown) =>
        (typeof value === 'string' ? value : '').trim().toUpperCase();
      const codes = currencies.map((item) => currencyCode(item.code));
      if (!currencies.length) throw new BadRequestException('Select at least one currency');
      if (new Set(codes).size !== codes.length)
        throw new ConflictException('Each currency can only be selected once');
      if (codes.some((code) => !isISO4217CurrencyCode(code)))
        throw new BadRequestException('Currency codes must be valid ISO 4217 codes');
      if (
        currencies.some((item) => {
          const rate = Number(item.rate);
          return !Number.isFinite(rate) || rate <= 0;
        })
      )
        throw new BadRequestException('Every currency must have a positive exchange rate');
      const defaultCurrency = currencyCode(data.defaultCurrency);
      const selectedDefault = currencies.find(
        (item) => currencyCode(item.code) === defaultCurrency,
      );
      if (!selectedDefault || selectedDefault.active === false)
        throw new BadRequestException('The default currency must be selected and active');
      if (Number(selectedDefault.rate) !== 1)
        throw new BadRequestException('The default currency exchange rate must be 1');
    }
    if (section === 'preferences') {
      if (data.fiscalYearStart !== undefined &&
        !['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].includes(String(data.fiscalYearStart)))
        throw new BadRequestException('Fiscal year must start in a valid calendar month');
      if (data.timezone !== undefined) {
        if (typeof data.timezone !== 'string' || data.timezone.length > 80)
          throw new BadRequestException('Select a valid reporting time zone');
        try { new Intl.DateTimeFormat('en-US', { timeZone: data.timezone }); }
        catch { throw new BadRequestException('Select a valid IANA reporting time zone'); }
      }
    }
    if (section === 'branches' && Array.isArray(items)) {
      const branches = items.map((item) => item as Record<string, unknown>);
      const hierarchy =
        data.hierarchy && typeof data.hierarchy === 'object' && !Array.isArray(data.hierarchy)
          ? (data.hierarchy as Record<string, unknown>)
          : {};
      const hierarchyLevels = hierarchy.levels === 2 ? 2 : 3;
      const labels = ['topLabel', 'middleLabel', 'locationLabel'];
      if (
        labels.some(
          (key) =>
            hierarchy[key] !== undefined &&
            (typeof hierarchy[key] !== 'string' || !String(hierarchy[key]).trim()),
        )
      )
        throw new BadRequestException('Every location hierarchy label must be a non-empty name');
      const states = Array.isArray(data.states)
        ? data.states.map((item) => item as Record<string, unknown>)
        : [];
      const regions = Array.isArray(data.regions)
        ? data.regions.map((item) => item as Record<string, unknown>)
        : [];
      if (states.length > 100 || regions.length > 500)
        throw new BadRequestException('Organisation hierarchy is too large');
      const validId = (value: unknown) =>
        typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      const stateIds = states.map((item) => item.id);
      const regionIds = regions.map((item) => item.id);
      const hierarchical = states.length > 0 || regions.length > 0;
      if (branches.some((item) => !validId(item.id)))
        throw new BadRequestException('Every operating location requires a valid id');
      if (hierarchical) {
        if (
          states.some(
            (item) => !validId(item.id) || typeof item.name !== 'string' || !item.name.trim(),
          )
        )
          throw new BadRequestException('Every state requires a valid id and name');
        if (new Set(stateIds).size !== stateIds.length)
          throw new ConflictException('State ids must be unique');
        const stateNames = states.map((item) => String(item.name).trim().toLowerCase());
        if (new Set(stateNames).size !== stateNames.length)
          throw new ConflictException('State names must be unique');
        if (
          hierarchyLevels === 3 &&
          regions.some(
            (item) =>
              !validId(item.id) ||
              !stateIds.includes(item.stateId) ||
              typeof item.name !== 'string' ||
              !item.name.trim(),
          )
        )
          throw new BadRequestException('Every region requires a valid state and name');
        if (new Set(regionIds).size !== regionIds.length)
          throw new ConflictException('Region ids must be unique');
        const regionKeys = regions.map(
          (item) => `${String(item.stateId)}:${String(item.name).trim().toLowerCase()}`,
        );
        if (new Set(regionKeys).size !== regionKeys.length)
          throw new ConflictException('Region names must be unique within a state');
      }
      const validParentIds = hierarchyLevels === 2 ? stateIds : regionIds;
      if (branches.some((item) => item.regionId !== null && !validParentIds.includes(item.regionId)))
        throw new BadRequestException(
          'Every assigned operating location requires a valid parent location',
        );
      const names = branches.map((item) => (typeof item.name === 'string' ? item.name.trim() : ''));
      if (names.some((name) => !name))
        throw new BadRequestException('Every branch requires a name');
      if (branches.some((item) =>
        item.regionId !== null &&
        (typeof item.address !== 'string' || !item.address.trim()),
      ))
        throw new BadRequestException('Every branch requires an address');
      if (
        branches.some(
          (item) =>
            item.status !== undefined &&
            (typeof item.status !== 'string' || !['Active', 'Inactive'].includes(item.status)),
        )
      )
        throw new BadRequestException('Branch status must be Active or Inactive');
      if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
        throw new ConflictException('Branch names must be unique');
      const managerIds: unknown[] = [];
      for (const item of [...states, ...regions, ...branches]) {
        if (Array.isArray(item.managerIds)) {
          for (const managerId of item.managerIds as unknown[]) managerIds.push(managerId);
        }
      }
      if (
        [...states, ...regions, ...branches].some(
          (item) => item.managerIds !== undefined && !Array.isArray(item.managerIds),
        )
      )
        throw new BadRequestException('Manager assignments must be an array');
      if (managerIds.some((id) => !validId(id)))
        throw new BadRequestException('Manager assignments contain an invalid id');
      if (managerIds.length) {
        const validManagers = await this.prisma.membership.count({
          where: {
            organizationId,
            id: { in: [...new Set(managerIds as string[])] },
            user: { isActive: true },
          },
        });
        if (validManagers !== new Set(managerIds).size)
          throw new BadRequestException('Managers must be active members of this organisation');
      }
    }
    if (section === 'currencies' && Array.isArray(items)) {
      const currencies = items.map((item) => item as Record<string, unknown>);
      const codes = currencies.map((item) =>
        typeof item.code === 'string' ? item.code.toUpperCase() : '',
      );
      if (codes.some((code) => !/^[A-Z]{3}$/.test(code)))
        throw new BadRequestException('Every currency requires a valid three-letter code');
      if (new Set(codes).size !== codes.length)
        throw new ConflictException('Currency codes must be unique');
      if (
        currencies.some((item) => {
          const rate = Number(item.rate);
          return (
            typeof item.name !== 'string' ||
            !item.name.trim() ||
            !Number.isFinite(rate) ||
            rate <= 0
          );
        })
      )
        throw new BadRequestException('Every currency requires a name and positive exchange rate');
    }
    if (section === 'security') {
      if (Object.values(data).some((value) => typeof value !== 'boolean'))
        throw new BadRequestException('Security control values must be true or false');
    }
    if (section === 'integrations' && Array.isArray(items)) {
      if (
        items.some((item) => {
          const entry = item as Record<string, unknown>;
          return (
            typeof entry.id !== 'string' || !entry.id.trim() || typeof entry.connected !== 'boolean'
          );
        })
      )
        throw new BadRequestException('Every integration requires an id and connection state');
    }
  }

  async getOnboarding(organizationId: string) {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: {
        name: true,
        onboardingData: true,
        onboardingStep: true,
        onboardingCompletedAt: true,
      },
    });
    return {
      organizationName: organization.name,
      onboardingData: organization.onboardingData,
      onboardingStep: organization.onboardingStep,
      onboardingCompletedAt: organization.onboardingCompletedAt,
    };
  }

  async saveOnboardingStep(organizationId: string, step: StepName, payload: object) {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { onboardingData: true, onboardingStep: true },
    });
    const current = this.asObject(organization.onboardingData);
    const values = payload as Record<string, unknown>;
    const stepIndex = STEP_ORDER.indexOf(step);
    const data: Prisma.OrganizationUpdateInput = {
      onboardingData: { ...current, [step]: values } as Prisma.InputJsonObject,
      onboardingStep: Math.max(organization.onboardingStep, stepIndex + 1),
    };

    if (step === 'business' && typeof values.businessName === 'string') {
      data.name = values.businessName.trim();
    }
    if (step === 'financial' && typeof values.baseCurrency === 'string') {
      data.baseCurrency = values.baseCurrency.toUpperCase();
    }
    if (step === 'tax' && typeof values.taxCountry === 'string') {
      if (values.taxCountry !== 'Nigeria' && values.salesVatRate !== 'Configure after setup')
        throw new BadRequestException('Configure the verified sales tax rate after selecting the company tax jurisdiction');
      data.countryCode = COUNTRY_CODES[values.taxCountry];
      data.taxJurisdiction = typeof values.taxJurisdiction === 'string'
        ? values.taxJurisdiction.trim().replace(/\s+/g, ' ') || null
        : undefined;
      return this.prisma.$transaction(async (tx) => {
        const updated = await tx.organization.update({
          where: { id: organizationId },
          data,
          select: { onboardingData: true, onboardingStep: true, onboardingCompletedAt: true },
        });
        if (values.taxCountry === 'Nigeria') {
          const defaults = [
            { name: 'Standard VAT', rate: 7.5, description: 'Nigeria standard VAT treatment.' },
            { name: 'Zero-Rated', rate: 0, description: 'Nigeria zero-rated VAT treatment.' },
            { name: 'Tax Exempt', rate: 0, description: 'Nigeria VAT-exempt treatment.' },
          ];
          for (const rate of defaults) {
            await tx.taxRate.upsert({
              where: { organizationId_name: { organizationId, name: rate.name } },
              create: {
                ...rate,
                organizationId,
                countryCode: 'NG',
                isDefault: false,
                effectiveFrom: new Date(new Date().toISOString().slice(0, 10)),
              },
              update: {},
            });
          }
          const selectedDefault = values.vatRegistered === 'Yes'
            ? values.salesVatRate === '7.5%'
              ? 'Standard VAT'
              : values.salesVatRate === '0%'
                ? 'Zero-Rated'
                : values.salesVatRate === 'Exempt'
                  ? 'Tax Exempt'
                  : null
            : null;
          await tx.taxRate.updateMany({
            where: { organizationId, countryCode: 'NG', jurisdiction: null, isDefault: true },
            data: { isDefault: false },
          });
          if (selectedDefault) {
            await tx.taxRate.updateMany({
              where: {
                organizationId,
                countryCode: 'NG',
                jurisdiction: null,
                name: selectedDefault,
                isActive: true,
              },
              data: { isDefault: true },
            });
          }
        }
        return updated;
      });
    }

    return this.prisma.organization.update({
      where: { id: organizationId },
      data,
      select: { onboardingData: true, onboardingStep: true, onboardingCompletedAt: true },
    });
  }

  async completeOnboarding(organizationId: string) {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { onboardingData: true },
    });
    const onboarding = this.asObject(organization.onboardingData);
    const missing = STEP_ORDER.filter((step) => !(step in onboarding));
    if (missing.length) {
      throw new BadRequestException(`Complete all onboarding steps first: ${missing.join(', ')}`);
    }
    return this.prisma.organization.update({
      where: { id: organizationId },
      data: { onboardingStep: STEP_ORDER.length, onboardingCompletedAt: new Date() },
      select: { onboardingData: true, onboardingStep: true, onboardingCompletedAt: true },
    });
  }

  private asObject(value: Prisma.JsonValue): Prisma.JsonObject {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
}
