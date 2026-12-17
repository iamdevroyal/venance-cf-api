/**
 * Immutable 18-decimal native VERY wei arithmetic backed strictly by BigInt.
 * Binary floats are prohibited for financial amounts.
 */
export class WeiAmount {
  public static readonly DECIMALS = 18;
  private static readonly TEN = 10n;
  private static readonly SCALE = 10n ** 18n;
  private readonly value: bigint;

  private constructor(value: bigint) {
    if (value < 0n) {
      throw new Error(`Wei amount must be non-negative, got: ${value.toString()}`);
    }
    this.value = value;
  }

  public static zero(): WeiAmount {
    return new WeiAmount(0n);
  }

  public static fromWei(wei: string | bigint): WeiAmount {
    if (typeof wei === 'bigint') {
      return new WeiAmount(wei);
    }
    const trimmed = wei.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Wei amount must be a non-negative base-10 integer string, got: ${wei}`);
    }
    return new WeiAmount(BigInt(trimmed));
  }

  public static fromHex(hex: string): WeiAmount {
    const clean = hex.trim().toLowerCase();
    const normalized = clean.startsWith('0x') ? clean.slice(2) : clean;
    if (!normalized || !/^[0-9a-f]+$/.test(normalized)) {
      throw new Error(`Invalid hexadecimal wei string: ${hex}`);
    }
    return new WeiAmount(BigInt(`0x${normalized}`));
  }

  public static fromVeryString(amount: string): WeiAmount {
    const trimmed = amount.trim();
    if (!/^\d+(?:\.\d{1,18})?$/.test(trimmed)) {
      throw new Error(`Invalid VERY decimal string (max 18 decimals): ${amount}`);
    }

    const [whole = '0', frac = ''] = trimmed.split('.');
    const paddedFrac = frac.padEnd(WeiAmount.DECIMALS, '0');
    return new WeiAmount(BigInt(whole) * WeiAmount.SCALE + BigInt(paddedFrac));
  }

  public toBigInt(): bigint {
    return this.value;
  }

  public toWei(): string {
    return this.value.toString();
  }

  public toVeryString(trimTrailingZeros = true): string {
    const whole = this.value / WeiAmount.SCALE;
    const rem = (this.value % WeiAmount.SCALE).toString().padStart(WeiAmount.DECIMALS, '0');
    if (!trimTrailingZeros) {
      return `${whole.toString()}.${rem}`;
    }
    const trimmedFrac = rem.replace(/0+$/, '');
    return trimmedFrac === '' ? whole.toString() : `${whole.toString()}.${trimmedFrac}`;
  }

  public add(other: WeiAmount): WeiAmount {
    return new WeiAmount(this.value + other.value);
  }

  public sub(other: WeiAmount): WeiAmount {
    if (this.value < other.value) {
      throw new Error(
        `Cannot subtract ${other.toWei()} wei from ${this.toWei()} wei.`,
      );
    }
    return new WeiAmount(this.value - other.value);
  }

  public equals(other: WeiAmount): boolean {
    return this.value === other.value;
  }

  public gt(other: WeiAmount): boolean {
    return this.value > other.value;
  }

  public gte(other: WeiAmount): boolean {
    return this.value >= other.value;
  }

  public lt(other: WeiAmount): boolean {
    return this.value < other.value;
  }

  public lte(other: WeiAmount): boolean {
    return this.value <= other.value;
  }

  public mulBps(bps: number | bigint): WeiAmount {
    const factor = typeof bps === 'bigint' ? bps : BigInt(bps);
    if (factor < 0n) {
      throw new Error('Basis points must be non-negative.');
    }
    return new WeiAmount((this.value * factor) / 10_000n);
  }

  public isZero(): boolean {
    return this.value === 0n;
  }

  public static scalePower(exp: number): bigint {
    return WeiAmount.TEN ** BigInt(exp);
  }
}

/**
 * Immutable 2-decimal NGN kobo arithmetic backed strictly by BigInt.
 */
export class KoboAmount {
  public static readonly DECIMALS = 2;
  private static readonly SCALE = 100n;
  private readonly value: bigint;

  private constructor(value: bigint) {
    if (value < 0n) {
      throw new Error(`Kobo amount must be non-negative, got: ${value.toString()}`);
    }
    this.value = value;
  }

  public static zero(): KoboAmount {
    return new KoboAmount(0n);
  }

  public static fromKobo(kobo: string | bigint | number): KoboAmount {
    if (typeof kobo === 'bigint') {
      return new KoboAmount(kobo);
    }
    if (typeof kobo === 'number') {
      if (!Number.isSafeInteger(kobo)) {
        throw new Error(`Unsafe integer passed to KoboAmount: ${kobo}`);
      }
      return new KoboAmount(BigInt(kobo));
    }
    const trimmed = kobo.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Kobo amount must be a non-negative integer string, got: ${kobo}`);
    }
    return new KoboAmount(BigInt(trimmed));
  }

  public static fromNairaString(amount: string): KoboAmount {
    const trimmed = amount.trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
      throw new Error(`Invalid NGN decimal string (max 2 decimals): ${amount}`);
    }
    const [whole = '0', frac = ''] = trimmed.split('.');
    return new KoboAmount(BigInt(whole) * KoboAmount.SCALE + BigInt(frac.padEnd(2, '0')));
  }

  public toBigInt(): bigint {
    return this.value;
  }

  public toKobo(): string {
    return this.value.toString();
  }

  public toSafeNumber(): number {
    if (this.value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Kobo amount exceeds JS MAX_SAFE_INTEGER: ${this.value.toString()}`);
    }
    return Number(this.value);
  }

  public toNairaString(): string {
    const whole = this.value / KoboAmount.SCALE;
    const frac = (this.value % KoboAmount.SCALE).toString().padStart(2, '0');
    return `${whole.toString()}.${frac}`;
  }

  public add(other: KoboAmount): KoboAmount {
    return new KoboAmount(this.value + other.value);
  }

  public sub(other: KoboAmount): KoboAmount {
    if (this.value < other.value) {
      throw new Error(
        `Cannot subtract ${other.toKobo()} kobo from ${this.toKobo()} kobo.`,
      );
    }
    return new KoboAmount(this.value - other.value);
  }

  public static fromVeryAtRateKobo(veryWei: WeiAmount, rateKoboPerVery: bigint): KoboAmount {
    return new KoboAmount((veryWei.toBigInt() * rateKoboPerVery) / (10n ** 18n));
  }
}
