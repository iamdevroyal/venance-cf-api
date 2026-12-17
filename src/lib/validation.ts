import type { ZodError, ZodType } from 'zod';

export type ValidationErrorsMap = Record<string, string[]>;

export class AppHttpError extends Error {
  public readonly status: number;
  public readonly errors?: ValidationErrorsMap;

  constructor(status: number, message: string, errors?: ValidationErrorsMap) {
    super(message);
    this.name = 'AppHttpError';
    this.status = status;
    this.errors = errors;
  }
}

export function formatZodErrors(err: ZodError): {
  message: string;
  errors: ValidationErrorsMap;
} {
  const errors: ValidationErrorsMap = {};

  for (const issue of err.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : '_root';
    if (!errors[key]) {
      errors[key] = [];
    }
    errors[key].push(issue.message);
  }

  const firstKey = Object.keys(errors)[0];
  const firstMsg = (firstKey ? errors[firstKey]?.[0] : undefined) ?? 'The given data was invalid.';

  return {
    message: firstMsg,
    errors,
  };
}

export function parseOrThrow422<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const formatted = formatZodErrors(parsed.error);
    throw new AppHttpError(422, formatted.message, formatted.errors);
  }
  return parsed.data;
}

export function throwFieldError(field: string, message: string, status = 422): never {
  throw new AppHttpError(status, message, { [field]: [message] });
}

/**
 * Normalize raw PostgreSQL `TIMESTAMP WITHOUT TIME ZONE` string values returned
 * by `txDb.execute(...)` so bare `YYYY-MM-DD HH:mm:ss` strings parse as UTC
 * regardless of the host Node process's local timezone.
 */
export function parsePgTimestamp(value: unknown): Date {
  if (value instanceof Date) return value;
  const raw = String(value ?? '').trim();
  if (!raw) return new Date(Number.NaN);
  const normalized =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(raw) &&
    !raw.endsWith('Z') &&
    !/[+-]\d{2}(:?\d{2})?$/.test(raw)
      ? `${raw.replace(' ', 'T')}Z`
      : raw;
  return new Date(normalized);
}
