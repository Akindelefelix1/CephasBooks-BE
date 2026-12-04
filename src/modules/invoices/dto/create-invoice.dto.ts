import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsBoolean,
  IsISO4217CurrencyCode,
  IsNumber,
  IsInt,
  IsOptional,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';

export class InvoiceItemDto {
  @ApiProperty() @IsString() @MaxLength(160) name!: string;
  @ApiProperty() @IsString() @MaxLength(500) description!: string;
  @ApiProperty() @IsNumber({ maxDecimalPlaces: 4 }) @Min(0.0001) quantity!: number;
  @ApiProperty() @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) unitPrice!: number;
  @ApiPropertyOptional() @IsOptional() @IsUUID() taxRateId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) taxRateVersion?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) taxName?: string;
  @ApiProperty({ default: 0 }) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) @Max(100) taxRate = 0;
}

export class CreateInvoiceDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() branchId?: string;
  @ApiPropertyOptional({
    description: 'Optional project used to classify later customer payments.',
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;
  @ApiProperty() @IsUUID() customerId!: string;
  @ApiPropertyOptional({ readOnly: true }) @IsOptional() @IsString() @MaxLength(50) number?: string;
  @ApiPropertyOptional({ description: 'Email the invoice and customer statement after saving.' })
  @IsOptional()
  @IsBoolean()
  sendEmail?: boolean;
  @ApiPropertyOptional({
    deprecated: true,
    description:
      'Legacy compatibility field. Invoice delivery is not restricted by customer credit limits and this value is ignored.',
  })
  @IsOptional()
  @IsBoolean()
  creditLimitOverride?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  creditLimitOverrideReason?: string;
  @ApiPropertyOptional() @IsOptional() @IsISO4217CurrencyCode() currency?: string;
  @ApiProperty() @IsDateString() issueDate!: string;
  @ApiPropertyOptional({
    description: 'Calculated from the selected invoice terms, or customer terms when omitted.',
  })
  @IsOptional()
  @IsDateString()
  dueDate?: string;
  @ApiPropertyOptional({
    description: 'Invoice payment terms label, including a custom arrangement.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  paymentTerms?: string;
  @ApiPropertyOptional({
    description: 'Calendar days until due; must match a preset term when one is selected.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(3650)
  paymentTermsDays?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) shippingAddress?: string;
  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  shippingAmount = 0;
  @ApiProperty({ type: [InvoiceItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];
}

export class SendInvoiceDto {
  @ApiPropertyOptional({
    deprecated: true,
    description:
      'Legacy compatibility field. Invoice delivery is not restricted by customer credit limits and this value is ignored.',
  })
  @IsOptional()
  @IsBoolean()
  creditLimitOverride?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  creditLimitOverrideReason?: string;
}

export class VoidInvoiceDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}
