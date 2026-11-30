export interface TaxRateVersion {
  version: number;
  countryCode: string;
  jurisdiction: string | null;
  name: string;
  rate: unknown;
  description: string | null;
  isActive: boolean;
  isDefault: boolean;
  effectiveFrom: Date | string;
  effectiveTo: Date | string | null;
}

export function taxDateString(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

export function taxDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function previousTaxDay(value: Date | string): Date {
  const date = taxDate(taxDateString(value));
  date.setUTCDate(date.getUTCDate() - 1);
  return date;
}

export function taxRateVersionAt<T extends TaxRateVersion, U extends TaxRateVersion>(
  current: T,
  revisions: readonly U[],
  asOf: Date | string,
): T | U | undefined {
  const date = taxDateString(asOf);
  const versions: Array<T | U> = [current, ...revisions];
  return versions
    .filter((version) =>
      taxDateString(version.effectiveFrom) <= date &&
      (!version.effectiveTo || taxDateString(version.effectiveTo) >= date),
    )
    .sort((left, right) =>
      taxDateString(right.effectiveFrom).localeCompare(taxDateString(left.effectiveFrom)) ||
      right.version - left.version,
    )[0];
}

export function matchesTaxJurisdiction(
  rate: Pick<TaxRateVersion, 'countryCode' | 'jurisdiction'>,
  countryCode: string,
  jurisdiction: string | null,
): boolean {
  if (rate.countryCode !== countryCode) return false;
  if (!rate.jurisdiction) return true;
  if (!jurisdiction) return false;
  return rate.jurisdiction.trim().toLocaleLowerCase() === jurisdiction.trim().toLocaleLowerCase();
}

export function cleanTaxJurisdiction(value?: string | null): string | null {
  const clean = value?.trim().replace(/\s+/g, ' ');
  return clean || null;
}
