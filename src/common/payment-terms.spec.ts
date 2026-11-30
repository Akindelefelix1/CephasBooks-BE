import {
  addPaymentTermDays,
  calendarDaysBetween,
  invoicePaymentTermDays,
} from './payment-terms.ts';

describe('invoice payment terms', () => {
  it.each([
    ['Due on Receipt', 0],
    ['Cash on Delivery (COD)', 0],
    ['Cash in Advance (CIA)', 0],
    ['Net 7', 7],
    ['Net 15', 15],
    ['Net 30', 30],
    ['Net 45', 45],
    ['Net 60', 60],
    ['Net 90', 90],
    ['1/10 Net 30', 30],
    ['2/10 Net 30', 30],
    ['2/15 Net 45', 45],
  ])('uses %s as a %i-day due period', (label, days) => {
    expect(invoicePaymentTermDays(label)).toBe(days);
  });

  it('calculates calendar-day due dates across month and year boundaries', () => {
    expect(addPaymentTermDays('2026-12-28', 7).toISOString().slice(0, 10)).toBe('2027-01-04');
    expect(calendarDaysBetween('2026-12-28', '2027-01-04')).toBe(7);
    expect(invoicePaymentTermDays('Custom arrangement')).toBeUndefined();
  });
});
