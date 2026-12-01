import { createRequire } from 'node:module';
import { domainToASCII } from 'node:url';

const require = createRequire(import.meta.url);
const exactDomains = new Set(
  (require('disposable-email-domains') as typeof import('disposable-email-domains')).map(
    normalizeDomain,
  ),
);
const wildcardDomains = new Set(
  (
    require(
      'disposable-email-domains/wildcard.json',
    ) as typeof import('disposable-email-domains/wildcard.json')
  ).map(normalizeDomain),
);

function normalizeDomain(domain: string): string {
  return domainToASCII(domain.trim().replace(/\.$/, '').toLowerCase()).toLowerCase();
}

export function isDisposableEmailAddress(email: string): boolean {
  const atIndex = email.lastIndexOf('@');
  if (atIndex <= 0) return false;

  const domain = normalizeDomain(email.slice(atIndex + 1));
  if (!domain) return false;
  if (exactDomains.has(domain)) return true;

  const labels = domain.split('.');
  return labels.some((_, index) => wildcardDomains.has(labels.slice(index).join('.')));
}
