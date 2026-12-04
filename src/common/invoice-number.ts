import { randomUUID } from 'node:crypto';

export async function generateInvoiceNumber(isTaken: (number: string) => Promise<boolean>) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const number = `INV-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
    if (!(await isTaken(number))) return number;
  }
  throw new Error('Unable to generate a unique invoice number. Please try again.');
}
