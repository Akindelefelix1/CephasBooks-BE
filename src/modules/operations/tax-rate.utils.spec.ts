import { matchesTaxJurisdiction, taxRateVersionAt } from './tax-rate.utils.ts';

const current = {
  version: 2,
  countryCode: 'NG',
  jurisdiction: null,
  name: 'Standard VAT',
  rate: 10,
  description: null,
  isActive: true,
  isDefault: true,
  effectiveFrom: '2026-07-01',
  effectiveTo: null,
};

const prior = {
  ...current,
  version: 1,
  rate: 7.5,
  effectiveFrom: '2020-01-01',
  effectiveTo: '2026-06-30',
};

describe('tax-rate version helpers', () => {
  it('resolves the rate version effective on either side of a scheduled change', () => {
    expect(taxRateVersionAt(current, [prior], '2026-06-30')?.version).toBe(1);
    expect(taxRateVersionAt(current, [prior], '2026-07-01')?.version).toBe(2);
    expect(taxRateVersionAt(current, [prior], '2019-12-31')).toBeUndefined();
  });

  it('matches country-wide rates and restricts regional rates to the configured region', () => {
    expect(matchesTaxJurisdiction(current, 'NG', 'Lagos')).toBe(true);
    expect(matchesTaxJurisdiction({ ...current, jurisdiction: 'Lagos' }, 'NG', 'LAGOS')).toBe(true);
    expect(matchesTaxJurisdiction({ ...current, jurisdiction: 'Lagos' }, 'NG', 'Abuja')).toBe(false);
    expect(matchesTaxJurisdiction(current, 'GH', 'Lagos')).toBe(false);
  });
});
