import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsInt,
  IsEmail,
  IsEnum,
  IsISO4217CurrencyCode,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  BillStatus,
  ExpenseStatus,
  PurchaseOrderStatus,
  PurchaseRequestStatus,
} from '@prisma/client';
export class PurchaseLineDto {
  @IsString() @MaxLength(160) name!: string;
  @IsString() @MaxLength(500) description!: string;
  @Type(() => Number) @IsNumber() @Min(0.0001) quantity!: number;
  @Type(() => Number) @IsNumber() @Min(0) unitPrice!: number;
  @IsOptional() @IsUUID() taxRateId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) taxRateVersion?: number;
  @IsOptional() @IsString() @MaxLength(100) taxName?: string;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) @Max(100) taxRate = 0;
}
export class SupplierDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsString() displayName!: string;
  @IsOptional() @IsString() companyName?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() taxId?: string;
  @IsOptional() @IsString() bankDetails?: string;
  @IsOptional() @IsString() paymentTerms?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(3650) paymentTermsDays?: number;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() notes?: string;
}
export class RequestDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsString() number!: string;
  @IsString() requestedBy!: string;
  @IsDateString() requiredDate!: string;
  @IsOptional() @IsISO4217CurrencyCode() currency?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseLineDto)
  items!: PurchaseLineDto[];
  @IsOptional() @IsString() notes?: string;
}
export class OrderDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsUUID() supplierId!: string;
  @IsOptional() @IsUUID() requestId?: string;
  @IsString() number!: string;
  @IsDateString() orderDate!: string;
  @IsDateString() deliveryDate!: string;
  @IsOptional() @IsISO4217CurrencyCode() currency?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseLineDto)
  items!: PurchaseLineDto[];
  @IsOptional() @IsString() notes?: string;
}
export class BillDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsUUID() supplierId!: string;
  @IsOptional() @IsUUID() purchaseOrderId?: string;
  @IsString() number!: string;
  @IsDateString() issueDate!: string;
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsISO4217CurrencyCode() currency?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseLineDto)
  items!: PurchaseLineDto[];
  @IsOptional() @IsString() notes?: string;
}
export class SupplierPaymentDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsUUID() billId!: string;
  @IsOptional() @IsUUID() bankAccountId?: string;
  @IsString() reference!: string;
  @IsDateString() paymentDate!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsString() method!: string;
  @IsOptional() @IsString() notes?: string;
}
export class ExpenseDto {
  @IsOptional() @IsUUID() branchId?: string;
  @IsOptional() @IsUUID() projectId?: string;
  @IsOptional() @IsUUID() supplierId?: string;
  @IsOptional() @IsUUID() bankAccountId?: string;
  @IsString() reference!: string;
  @IsDateString() expenseDate!: string;
  @IsString() merchant!: string;
  @IsString() category!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) taxAmount?: number;
  @IsOptional() @IsUUID() taxRateId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) taxRateVersion?: number;
  @IsOptional() @IsISO4217CurrencyCode() currency?: string;
  @IsOptional() @IsString() notes?: string;
}
export class RequestStatusDto {
  @IsEnum(PurchaseRequestStatus) status!: PurchaseRequestStatus;
}
export class OrderStatusDto {
  @IsEnum(PurchaseOrderStatus) status!: PurchaseOrderStatus;
}
export class BillStatusDto {
  @IsEnum(BillStatus) status!: BillStatus;
}
export class ExpenseStatusDto {
  @IsEnum(ExpenseStatus) status!: ExpenseStatus;
}
export class ConvertOrderDto {
  @IsOptional() @IsString() number?: string;
  @IsDateString() issueDate!: string;
  @IsOptional() @IsDateString() dueDate?: string;
}

export class GoodsReceivedLineDto {
  @Type(() => Number) @IsNumber() @Min(0) orderLineIndex!: number;
  @IsOptional() @IsUUID() productId?: string;
  @Type(() => Number) @IsNumber() @Min(0.0001) receivedQuantity!: number;
  @Type(() => Number) @IsNumber() @Min(0) acceptedQuantity!: number;
  @Type(() => Number) @IsNumber() @Min(0) damagedQuantity!: number;
  @Type(() => Number) @IsNumber() @Min(0) rejectedQuantity!: number;
  @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

export class GoodsReceivedNoteDto {
  @IsUUID() purchaseOrderId!: string;
  @IsUUID() warehouseId!: string;
  @IsString() @MaxLength(80) reference!: string;
  @IsOptional() @IsString() @MaxLength(120) supplierReference?: string;
  @IsDateString() receivedDate!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => GoodsReceivedLineDto)
  items!: GoodsReceivedLineDto[];
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}
