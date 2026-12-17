const PBKDF2_ITERATIONS = 100_000;
const ENCRYPTED_PREFIX = 'enc:v1:';
const PBKDF2_PREFIX = 'pbkdf2:sha256:';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function constantTimeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const enc = new TextEncoder();
  const bytesA = typeof a === 'string' ? enc.encode(a) : a;
  const bytesB = typeof b === 'string' ? enc.encode(b) : b;

  if (bytesA.length !== bytesB.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

export async function hmacHex(
  algorithm: 'SHA-256' | 'SHA-512',
  secret: string,
  payload: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return toHex(new Uint8Array(sig));
}

export function randomHex(byteLength = 20): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/**
 * Hash PINs, staff passwords, OTPs, and KYC identifiers with WebCrypto PBKDF2-HMAC-SHA256.
 * Format: pbkdf2:sha256:<iterations>:<saltB64>:<hashB64>
 */
export async function hashSecret(plain: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(plain),
    'PBKDF2',
    false,
    ['deriveBits'],
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  return `${PBKDF2_PREFIX}${iterations}:${toBase64(salt)}:${toBase64(new Uint8Array(bits))}`;
}

export async function verifySecret(plain: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith(PBKDF2_PREFIX)) {
    return false;
  }

  const parts = storedHash.slice(PBKDF2_PREFIX.length).split(':');
  if (parts.length !== 3) {
    return false;
  }

  const iterations = Number.parseInt(parts[0] ?? '', 10);
  if (!Number.isFinite(iterations) || iterations < 10_000) {
    return false;
  }

  const salt = fromBase64(parts[1] ?? '');
  const expected = fromBase64(parts[2] ?? '');

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(plain),
    'PBKDF2',
    false,
    ['deriveBits'],
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  return constantTimeEqual(new Uint8Array(bits), expected);
}

async function importAesKey(masterKey: string): Promise<CryptoKey> {
  if (!masterKey || masterKey.trim().length < 16) {
    throw new Error('APP_MASTER_KEY must be configured (base64 32-byte key recommended).');
  }

  let keyBytes: Uint8Array;
  try {
    const decoded = fromBase64(masterKey);
    if (decoded.length === 32) {
      keyBytes = decoded;
    } else {
      const hashed = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(masterKey));
      keyBytes = new Uint8Array(hashed);
    }
  } catch {
    const hashed = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(masterKey));
    keyBytes = new Uint8Array(hashed);
  }

  return crypto.subtle.importKey(
    'raw',
    keyBytes as unknown as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSecretValue(plain: string, masterKey: string): Promise<string> {
  if (plain === '') {
    return '';
  }
  if (plain.startsWith(ENCRYPTED_PREFIX)) {
    return plain;
  }

  const key = await importAesKey(masterKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plain),
  );

  return `${ENCRYPTED_PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptSecretValue(stored: string | null, masterKey: string): Promise<string | null> {
  if (stored === null || stored === '') {
    return stored;
  }
  if (!stored.startsWith(ENCRYPTED_PREFIX)) {
    return stored;
  }

  const parts = stored.slice(ENCRYPTED_PREFIX.length).split(':');
  if (parts.length !== 2) {
    return null;
  }

  const iv = fromBase64(parts[0] ?? '');
  const cipherBytes = fromBase64(parts[1] ?? '');
  const key = await importAesKey(masterKey);

  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      cipherBytes as unknown as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export function maskSecretValue(plain: string | null): string | null {
  if (!plain) {
    return null;
  }
  if (plain.length <= 4) {
    return '••••';
  }
  return `••••${plain.slice(-4)}`;
}

/**
 * Decode RFC 4648 Base32 secret for RFC 6238 6-digit TOTP verification.
 */
function base32ToBytes(base32: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]!);
    if (idx === -1) {
      continue;
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return new Uint8Array(out);
}

export function generateBase32TotpSecret(byteLength = 20): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);

  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }

  return output;
}

export async function generateTotpCode(
  base32Secret: string,
  timestampMs = Date.now(),
  periodSeconds = 30,
  digits = 6,
): Promise<string> {
  const counter = Math.floor(timestampMs / 1000 / periodSeconds);
  const counterBytes = new Uint8Array(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) {
    counterBytes[i] = Number(c & 0xffn);
    c >>= 8n;
  }

  const secretBytes = base32ToBytes(base32Secret);
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );

  const hmac = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, counterBytes as unknown as BufferSource),
  );
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binCode =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  return String(binCode % mod).padStart(digits, '0');
}

export async function verifyTotpCode(
  base32Secret: string,
  code: string,
  windowSteps = 1,
  timestampMs = Date.now(),
): Promise<boolean> {
  const cleanCode = code.trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return false;
  }

  for (let offset = -windowSteps; offset <= windowSteps; offset++) {
    const candidate = await generateTotpCode(base32Secret, timestampMs + offset * 30_000);
    if (constantTimeEqual(candidate, cleanCode)) {
      return true;
    }
  }

  return false;
}
