import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { jest } from '@jest/globals';
import { MailService } from './mail.service.ts';

function expectMailRequest(
  fetchMock: jest.SpiedFunction<typeof fetch>,
  expectedUrl: string,
  expectedAuthorization: string,
  expectedBody: unknown,
) {
  const [url, request] = fetchMock.mock.calls[0] ?? [];
  expect(url).toBe(expectedUrl);
  expect(request?.method).toBe('POST');
  const headers = new Headers(request?.headers);
  expect(headers.get('Authorization')).toBe(expectedAuthorization);
  expect(headers.get('Content-Type')).toBe('application/json');
  const requestBody = request?.body;
  if (typeof requestBody !== 'string') throw new Error('Mail request body must be JSON text');
  const body: unknown = JSON.parse(requestBody);
  expect(body).toEqual(expectedBody);
}

describe('MailService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not report successful delivery when mail is unconfigured outside production', async () => {
    const config = {
      get: jest.fn((key: string) => (key === 'NODE_ENV' ? 'development' : undefined)),
    };
    const service = new MailService(config as never);

    await expect(
      service.send({
        to: 'customer@example.com',
        subject: 'Invoice',
        html: '<p>Invoice</p>',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('sends HTML invoices through Zoho with the configured sender and token', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    const service = new MailService({
      get: (key: string) =>
        ({
          ZOHO_MAIL_API_URL: 'https://mail.zoho.com/api/accounts/account/messages',
          ZOHO_MAIL_API_TOKEN: 'Zoho-oauthtoken secret-token',
          EMAIL_FROM: 'Cephas Books <billing@example.com>',
        })[key],
    } as never);

    await service.send({
      to: 'customer@example.com',
      subject: 'Invoice INV-1',
      html: '<p>Invoice body</p>',
    });

    expectMailRequest(
      fetch,
      'https://mail.zoho.com/api/accounts/account/messages',
      'Zoho-oauthtoken secret-token',
      {
        fromAddress: 'billing@example.com',
        toAddress: 'customer@example.com',
        subject: 'Invoice INV-1',
        content: '<p>Invoice body</p>',
        mailFormat: 'html',
      },
    );
  });

  it('sends HTML invoices through ZeptoMail with the configured sender name', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    const service = new MailService({
      get: (key: string) =>
        ({
          ZOHO_MAIL_API_URL: 'https://api.zeptomail.com/v1.1/email',
          ZOHO_MAIL_API_TOKEN: 'Zoho-enczapikey secret-token',
          EMAIL_FROM: 'Cephas Books <billing@example.com>',
        })[key],
    } as never);

    await service.send({
      to: 'customer@example.com',
      subject: 'Invoice INV-1',
      html: '<p>Invoice body</p>',
    });

    expectMailRequest(
      fetch,
      'https://api.zeptomail.com/v1.1/email',
      'Zoho-enczapikey secret-token',
      {
        from: { address: 'billing@example.com', name: 'Cephas Books' },
        to: [{ email_address: { address: 'customer@example.com' } }],
        subject: 'Invoice INV-1',
        htmlbody: '<p>Invoice body</p>',
      },
    );
  });

  it('reports provider rejection as an unsuccessful delivery', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('provider rejected request', { status: 503 }));
    const service = new MailService({
      get: (key: string) =>
        ({
          ZOHO_MAIL_API_URL: 'https://mail.zoho.com/api/accounts/account/messages',
          ZOHO_MAIL_API_TOKEN: 'secret-token',
          EMAIL_FROM: 'billing@example.com',
        })[key],
    } as never);

    await expect(
      service.send({
        to: 'customer@example.com',
        subject: 'Invoice INV-1',
        html: '<p>Invoice body</p>',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
