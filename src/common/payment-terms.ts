export const INVOICE_PAYMENT_TERM_PRESETS = [
  { label: 'Due on Receipt', days: 0 },
  { label: 'Cash on Delivery (COD)', days: 0 },
  { label: 'Cash in Advance (CIA)', days: 0 },
  { label: 'Net 7', days: 7 },
  { label: 'Net 15', days: 15 },
  { label: 'Net 30', days: 30 },
  { label: 'Net 45', days: 45 },
  { label: 'Net 60', days: 60 },
  { label: 'Net 90', days: 90 },
  { label: '1/10 Net 30', days: 30 },
  { label: '2/10 Net 30', days: 30 },
  { label: '2/15 Net 45', days: 45 },
] as const;

export function addPaymentTermDays(issueDate: string | Date, days: number): Date {
  const datePart =
    issueDate instanceof Date ? issueDate.toISOString().slice(0, 10) : issueDate.slice(0, 10);
  const dueDate = new Date(`${datePart}T00:00:00.000Z`);
  dueDate.setUTCDate(dueDate.getUTCDate() + days);
  return dueDate;
}

export function paymentTermLabel(days: number): string {
  return days === 0 ? 'Due on receipt' : `Net ${days}`;
}

export function invoicePaymentTermDays(label: string): number | undefined {
  return INVOICE_PAYMENT_TERM_PRESETS.find((term) => term.label === label)?.days;
}

export function calendarDaysBetween(start: string, end: string): number {
  const startDate = new Date(`${start.slice(0, 10)}T00:00:00.000Z`);
  const endDate = new Date(`${end.slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return Number.NaN;
  return Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000);
}

export function parsePaymentTermDays(value?: string): number {
  if (!value?.trim()) return 30;
  if (/^(due on receipt|due immediately|immediate)$/i.test(value.trim())) return 0;
  const days = value.match(/\d+/)?.[0];
  return days ? Math.min(3650, Math.max(0, Number(days))) : 30;
}
