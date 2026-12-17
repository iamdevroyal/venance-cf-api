import { eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../../db/client';
import { ledgerAccounts, ledgerEntries, ledgerJournals } from '../../db/schema';

export type AssetCode = 'VERY' | 'NGN';
export type EntryDirection = 'debit' | 'credit';
export type JournalType = 'standard' | 'reversing';

export interface LedgerPostingLine {
  accountCode: string;
  direction: EntryDirection;
  assetCode: AssetCode;
  amountBaseUnits: string;
}

export class LedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerInvariantError';
  }
}

export interface PostJournalInput {
  idempotencyKey: string;
  description: string;
  lines: LedgerPostingLine[];
  referenceType?: string | null;
  referenceId?: string | null;
  postedByType?: string | null;
  postedById?: number | null;
  journalType?: JournalType;
  reversesJournalId?: number | null;
}

export interface LedgerJournalWithEntries {
  journal: typeof ledgerJournals.$inferSelect;
  entries: Array<typeof ledgerEntries.$inferSelect>;
}

function normalizeIntegerString(numeric: string): string {
  const clean = numeric.trim();
  if (clean.includes('.')) {
    const whole = clean.split('.')[0] ?? '0';
    return whole === '' ? '0' : whole;
  }
  return clean === '' ? '0' : clean;
}

function inverseDirection(dir: EntryDirection): EntryDirection {
  return dir === 'debit' ? 'credit' : 'debit';
}

export class LedgerService {
  constructor(private readonly db: Database) {}

  public static assertLinesBalance(lines: LedgerPostingLine[]): void {
    const debits = new Map<AssetCode, bigint>();
    const credits = new Map<AssetCode, bigint>();

    for (const line of lines) {
      if (!/^\d+$/.test(line.amountBaseUnits) || BigInt(line.amountBaseUnits) <= 0n) {
        throw new LedgerInvariantError(
          `Ledger line amount must be a positive base-10 integer, got: ${line.amountBaseUnits}`,
        );
      }
      const amt = BigInt(line.amountBaseUnits);
      const bucket = line.direction === 'debit' ? debits : credits;
      bucket.set(line.assetCode, (bucket.get(line.assetCode) ?? 0n) + amt);
    }

    const assets = new Set<AssetCode>([...debits.keys(), ...credits.keys()]);
    for (const asset of assets) {
      const d = debits.get(asset) ?? 0n;
      const c = credits.get(asset) ?? 0n;
      if (d !== c) {
        throw new LedgerInvariantError(
          `Unbalanced ${asset} journal: debits (${d.toString()}) !== credits (${c.toString()}).`,
        );
      }
    }
  }

  /**
   * Post a balanced double-entry journal idempotently inside a DB transaction.
   * When called from inside another `db.transaction`, pass that `txDb` so row locks participate atomically.
   */
  public async postJournal(
    input: PostJournalInput,
    existingTx?: Database,
  ): Promise<LedgerJournalWithEntries> {
    if (!input.idempotencyKey || input.idempotencyKey.trim() === '') {
      throw new LedgerInvariantError('Idempotency key is required for ledger postings.');
    }

    if (input.lines.length < 2) {
      throw new LedgerInvariantError(
        'A double-entry journal requires at least two posting lines.',
      );
    }

    LedgerService.assertLinesBalance(input.lines);

    const runInTx = async (txDb: Database): Promise<LedgerJournalWithEntries> => {
      const [existingJournal] = await txDb
        .select()
        .from(ledgerJournals)
        .where(eq(ledgerJournals.idempotencyKey, input.idempotencyKey))
        .limit(1);

      if (existingJournal) {
        const existingEntries = await txDb
          .select()
          .from(ledgerEntries)
          .where(eq(ledgerEntries.journalId, existingJournal.id));
        return { journal: existingJournal, entries: existingEntries };
      }

      const accountCodes = Array.from(new Set(input.lines.map((l) => l.accountCode)));

      // Deterministic ID lock ordering prevents deadlocks across concurrent workers.
      const lockedRows = (await txDb.execute(sql`
        SELECT id, code, asset_code, normal_balance, balance_base_units
        FROM ledger_accounts
        WHERE code IN (${sql.join(accountCodes.map((c) => sql`${c}`), sql`, `)})
        ORDER BY id ASC
        FOR UPDATE
      `)) as unknown as Array<{
        id: number;
        code: string;
        asset_code: AssetCode;
        normal_balance: EntryDirection;
        balance_base_units: string;
      }>;

      const accountsByCode = new Map(lockedRows.map((row) => [row.code, row]));
      for (const code of accountCodes) {
        if (!accountsByCode.has(code)) {
          throw new LedgerInvariantError(`Ledger account not found: ${code}`);
        }
      }

      const now = new Date();
      const [journal] = await txDb
        .insert(ledgerJournals)
        .values({
          idempotencyKey: input.idempotencyKey,
          journalType: input.journalType ?? 'standard',
          reversesJournalId: input.reversesJournalId ?? null,
          referenceType: input.referenceType ?? null,
          referenceId: input.referenceId ?? null,
          description: input.description.slice(0, 255),
          postedByType: input.postedByType ?? null,
          postedById: input.postedById ?? null,
          postedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!journal) {
        throw new LedgerInvariantError('Failed to persist ledger journal.');
      }

      const runningBalances = new Map<string, bigint>();
      for (const row of lockedRows) {
        runningBalances.set(
          row.code,
          BigInt(normalizeIntegerString(String(row.balance_base_units))),
        );
      }

      const entriesToInsert = input.lines.map((line) => {
        const account = accountsByCode.get(line.accountCode)!;
        if (account.asset_code !== line.assetCode) {
          throw new LedgerInvariantError(
            `Asset mismatch on account ${account.code}: expected ${account.asset_code}, got ${line.assetCode}.`,
          );
        }

        const prev = runningBalances.get(account.code) ?? 0n;
        const amt = BigInt(line.amountBaseUnits);
        const next = account.normal_balance === line.direction ? prev + amt : prev - amt;
        runningBalances.set(account.code, next);

        return {
          journalId: journal.id,
          accountId: account.id,
          direction: line.direction,
          assetCode: line.assetCode,
          amountBaseUnits: line.amountBaseUnits,
          createdAt: now,
        };
      });

      const insertedEntries = await txDb
        .insert(ledgerEntries)
        .values(entriesToInsert)
        .returning();

      for (const row of lockedRows) {
        const nextBalance = runningBalances.get(row.code)!;
        await txDb
          .update(ledgerAccounts)
          .set({
            balanceBaseUnits: nextBalance.toString(),
            updatedAt: now,
          })
          .where(eq(ledgerAccounts.id, row.id));
      }

      return { journal, entries: insertedEntries };
    };

    if (existingTx) {
      return runInTx(existingTx);
    }

    return this.db.transaction(runInTx);
  }

  public async reverseJournal(
    originalJournalId: number,
    idempotencyKey: string,
    reason: string,
    postedByType?: string | null,
    postedById?: number | null,
    existingTx?: Database,
  ): Promise<LedgerJournalWithEntries> {
    const db = existingTx ?? this.db;

    const [original] = await db
      .select()
      .from(ledgerJournals)
      .where(eq(ledgerJournals.id, originalJournalId))
      .limit(1);

    if (!original) {
      throw new LedgerInvariantError(`Original journal not found: ${originalJournalId}`);
    }

    if (original.journalType === 'reversing') {
      throw new LedgerInvariantError('Cannot reverse a reversing journal.');
    }

    const [alreadyReversed] = await db
      .select()
      .from(ledgerJournals)
      .where(eq(ledgerJournals.reversesJournalId, original.id))
      .limit(1);

    if (alreadyReversed) {
      if (alreadyReversed.idempotencyKey === idempotencyKey) {
        const existingEntries = await db
          .select()
          .from(ledgerEntries)
          .where(eq(ledgerEntries.journalId, alreadyReversed.id));
        return { journal: alreadyReversed, entries: existingEntries };
      }
      throw new LedgerInvariantError(`Journal ${original.id} has already been reversed.`);
    }

    const origEntries = await db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.journalId, original.id));

    const accountIds = Array.from(new Set(origEntries.map((e) => e.accountId)));
    const accounts = await db
      .select()
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.id, accountIds));
    const accountById = new Map(accounts.map((a) => [a.id, a]));

    const reversalLines: LedgerPostingLine[] = origEntries.map((entry) => {
      const account = accountById.get(entry.accountId);
      if (!account) {
        throw new LedgerInvariantError(`Account ${entry.accountId} missing during reversal.`);
      }
      return {
        accountCode: account.code,
        direction: inverseDirection(entry.direction as EntryDirection),
        assetCode: entry.assetCode as AssetCode,
        amountBaseUnits: normalizeIntegerString(String(entry.amountBaseUnits)),
      };
    });

    return this.postJournal(
      {
        idempotencyKey,
        description: `Reversal of journal #${original.id}: ${reason}`,
        lines: reversalLines,
        referenceType: original.referenceType,
        referenceId: original.referenceId,
        postedByType: postedByType ?? null,
        postedById: postedById ?? null,
        journalType: 'reversing',
        reversesJournalId: original.id,
      },
      existingTx,
    );
  }
}
