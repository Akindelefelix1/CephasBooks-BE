import { describe, expect, it } from '@jest/globals';
import { isDisposableEmailAddress } from './disposable-email.ts';

describe('isDisposableEmailAddress', () => {
  it('matches known disposable domains without regard to case', () => {
    expect(isDisposableEmailAddress('signup@MAILINATOR.COM')).toBe(true);
  });

  it('matches wildcard disposable domains and their subdomains', () => {
    expect(isDisposableEmailAddress('signup@a.33mail.com')).toBe(true);
  });

  it('does not match domain names that only contain a disposable domain as a suffix', () => {
    expect(isDisposableEmailAddress('signup@mailinator.com.example.org')).toBe(false);
    expect(isDisposableEmailAddress('signup@company.com')).toBe(false);
  });
});
