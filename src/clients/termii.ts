import type { SettingsResolver } from '../catalog/settingsCatalog';
import type { WorkerEnv } from '../env';

export interface SmsTransport {
  send(e164Phone: string, message: string): Promise<void>;
}

export class TermiiSmsClient implements SmsTransport {
  constructor(
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
  ) {}

  public async send(e164Phone: string, message: string): Promise<void> {
    const driver = this.resolver.string('otp_driver', 'log').trim().toLowerCase();

    if (driver === 'termii') {
      const baseUrl = this.resolver
        .string('termii_base_url', 'https://api.ng.termii.com')
        .replace(/\/+$/, '');
      const apiKey = (await this.resolver.secret('termii_api_key', '')).trim();
      const senderId = this.resolver.string('termii_sender_id', 'Venance');
      const channel = this.resolver.string('termii_channel', 'dnd');

      if (!apiKey) {
        throw new Error('TERMII_API_KEY is not configured for SMS OTP delivery.');
      }

      const destination = e164Phone.trim().replace(/^\+/, '');
      const response = await fetch(`${baseUrl}/api/sms/send`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          api_key: apiKey,
          to: destination,
          from: senderId,
          sms: message,
          type: 'plain',
          channel,
        }),
        signal: AbortSignal.timeout(8_000),
      });

      const body = (await response.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
      };

      if (!response.ok || String(body.code ?? '').toLowerCase() !== 'ok') {
        throw new Error(
          `Termii SMS delivery failed: ${body.message ?? response.status}`,
        );
      }

      return;
    }

    if ((this.env.APP_ENV ?? 'local').toLowerCase() === 'production') {
      throw new Error(
        'Log-only OTP driver cannot be used in production; configure otp_driver=termii.',
      );
    }

    console.info(
      JSON.stringify({
        event: 'otp.dev_log_dispatched',
        phone_tail: e164Phone.slice(-4),
        length: message.length,
        ...(this.env.APP_ENV === 'local' ? { dev_message: message } : {}),
      }),
    );
  }
}
