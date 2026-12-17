import { and, asc, count, desc, eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import {
  escrowDeposits,
  escrowReleases,
  p2pAdvertisements,
  p2pOrderMessages,
  p2pOrders,
  userPayoutAccounts,
  users,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import { DisputeService, serializeDispute } from '../escrow/disputeService';
import { EscrowDepositService, serializeEscrowDeposit } from '../escrow/escrowDepositService';
import { EscrowReleaseService, serializeEscrowRelease } from '../escrow/escrowReleaseService';
import { CUSTOMER_TOKENABLE_TYPE } from '../identity/constants';
import { LedgerService } from '../ledger/ledgerService';
import type { OrderStatus } from './orderStateMachine';
import {
  P2PAdvertisementService,
  type P2POrderRow,
  P2POrderService,
  serializeAd,
} from './p2pService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

const SETTLEMENT_UNLOCKED_STATUSES = new Set<OrderStatus>([
  'escrow_funded',
  'awaiting_settlement_payment',
  'payment_marked_sent',
  'payment_under_verification',
  'completed',
  'disputed',
  'escalated',
]);

async function formatOrders(
  db: ReturnType<typeof getDb>,
  orderRows: P2POrderRow[],
) {
  if (orderRows.length === 0) return [];

  const payoutIds = Array.from(new Set(orderRows.map((o) => o.payoutAccountId)));
  const orderIds = orderRows.map((o) => o.id);

  const [payoutRows, depositRows, releaseRows] = await Promise.all([
    db.select().from(userPayoutAccounts).where(or(...payoutIds.map((id) => eq(userPayoutAccounts.id, id)))),
    db.select().from(escrowDeposits).where(or(...orderIds.map((id) => eq(escrowDeposits.orderId, id)))),
    db.select().from(escrowReleases).where(or(...orderIds.map((id) => eq(escrowReleases.orderId, id)))),
  ]);

  const payoutMap = new Map(payoutRows.map((p) => [p.id, p]));
  const depositMap = new Map(depositRows.filter((d) => d.orderId !== null).map((d) => [d.orderId!, d]));
  const releaseMap = new Map(releaseRows.map((r) => [r.orderId, r]));

  return orderRows.map((order) => {
    const unlocked = SETTLEMENT_UNLOCKED_STATUSES.has(order.status as OrderStatus);
    const payout = payoutMap.get(order.payoutAccountId);
    const deposit = depositMap.get(order.id);
    const release = releaseMap.get(order.id);

    return {
      id: order.id,
      reference: order.reference,
      status: order.status,
      very_seller_id: order.verySellerId,
      very_buyer_id: order.veryBuyerId,
      seller_linked_address: order.sellerLinkedAddress,
      buyer_destination_address: order.buyerDestinationAddress,
      escrow_address: order.escrowAddress,
      price_kobo_per_very: order.priceKoboPerVery,
      base_very_amount_wei: normalizeInt(order.baseVeryAmountWei),
      unique_suffix_wei: normalizeInt(order.uniqueSuffixWei),
      expected_deposit_wei: normalizeInt(order.expectedDepositWei),
      fiat_amount_kobo: order.fiatAmountKobo,
      fee_wei: normalizeInt(order.feeWei),
      created_at: order.createdAt ? order.createdAt.toISOString() : null,
      deposit_deadline_at: order.depositDeadlineAt ? order.depositDeadlineAt.toISOString() : null,
      payment_deadline_at: order.paymentDeadlineAt ? order.paymentDeadlineAt.toISOString() : null,
      ngn_payout_instructions:
        unlocked && payout
          ? {
              bank_code: payout.bankCode,
              bank_name: payout.bankName,
              account_number: payout.accountNumber,
              account_name: payout.accountName,
            }
          : null,
      escrow_deposit: deposit ? serializeEscrowDeposit(deposit) : null,
      escrow_release: release ? serializeEscrowRelease(release) : null,
    };
  });
}

export function createPublicP2PRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/ads', async (c) => {
    const db = getDb(c);
    const side = (c.req.query('side') ?? '').trim();
    const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

    const whereClause =
      side === 'buy' || side === 'sell'
        ? and(eq(p2pAdvertisements.status, 'active'), eq(p2pAdvertisements.side, side))
        : eq(p2pAdvertisements.status, 'active');

    const [totalRow] = await db.select({ n: count() }).from(p2pAdvertisements).where(whereClause);

    const rows = await db
      .select({
        ad: p2pAdvertisements,
        owner: { id: users.id, kycTier: users.kycTier },
      })
      .from(p2pAdvertisements)
      .leftJoin(users, eq(users.id, p2pAdvertisements.userId))
      .where(whereClause)
      .orderBy(asc(p2pAdvertisements.priceKoboPerVery))
      .limit(perPage)
      .offset(offset);

    const items = rows.map(({ ad, owner }) => serializeAd(ad, owner && owner.id ? owner : null));
    return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
  });

  return router;
}

export function createCustomerP2PRoutes(
  gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway,
) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireCustomerAuth, requireCustomerActive);

  router.get('/my-ads', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;

    const ads = await db
      .select()
      .from(p2pAdvertisements)
      .where(eq(p2pAdvertisements.userId, user.id))
      .orderBy(desc(p2pAdvertisements.id));

    return c.json({ advertisements: ads.map((a) => serializeAd(a)) });
  });

  router.post('/ads', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const resolver = await SettingsResolver.load(db, c.env);

    const input = parseOrThrow422(
      z.object({
        side: z.enum(['buy', 'sell']),
        price_kobo_per_very: z.coerce.number().int().min(1),
        total_quantity_wei: z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer wei string.'),
        min_order_wei: z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer wei string.'),
        max_order_wei: z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer wei string.'),
        payout_account_id: z.coerce.number().int().optional().nullable(),
        terms: z.string().max(1000).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const service = new P2PAdvertisementService(db, resolver);
    const ad = await service.create(
      user,
      input.side,
      input.price_kobo_per_very,
      input.total_quantity_wei,
      input.min_order_wei,
      input.max_order_wei,
      input.payout_account_id ?? null,
      input.terms ?? null,
    );

    return c.json({ advertisement: serializeAd(ad) }, 201);
  });

  router.patch('/ads/:ad/status', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const adId = Number.parseInt(c.req.param('ad'), 10);
    if (!Number.isFinite(adId) || adId <= 0) {
      return c.json({ message: 'Advertisement not found.' }, 404);
    }

    const [ad] = await db
      .select()
      .from(p2pAdvertisements)
      .where(and(eq(p2pAdvertisements.id, adId), eq(p2pAdvertisements.userId, user.id)))
      .limit(1);

    if (!ad) {
      return c.json({ message: 'Advertisement not found.' }, 404);
    }

    const input = parseOrThrow422(
      z.object({ status: z.enum(['active', 'paused', 'closed']) }),
      await readJsonBody(c),
    );

    const [updated] = await db
      .update(p2pAdvertisements)
      .set({ status: input.status, updatedAt: new Date() })
      .where(eq(p2pAdvertisements.id, ad.id))
      .returning();

    return c.json({ advertisement: serializeAd(updated ?? ad) });
  });

  router.get('/orders', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const status = (c.req.query('status') ?? '').trim();

    const ownership = or(eq(p2pOrders.makerId, user.id), eq(p2pOrders.takerId, user.id));
    const whereClause = status !== '' ? and(ownership, eq(p2pOrders.status, status)) : ownership;

    const rows = await db
      .select()
      .from(p2pOrders)
      .where(whereClause)
      .orderBy(desc(p2pOrders.id))
      .limit(50);

    return c.json({ orders: await formatOrders(db, rows) });
  });

  router.post('/orders', rateLimitMiddleware('financial-write', 30, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const resolver = await SettingsResolver.load(db, c.env);

    const input = parseOrThrow422(
      z.object({
        advertisement_id: z.coerce.number().int().positive(),
        amount_wei: z.string().regex(/^[1-9]\d*$/, 'Must be a positive integer wei string.'),
        buyer_destination_address: z.string().min(1).max(64),
        payout_account_id: z.coerce.number().int().optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const orderService = new P2POrderService(db, resolver);
    const created = await orderService.createOrder(
      user,
      input.advertisement_id,
      input.amount_wei,
      input.buyer_destination_address,
      input.payout_account_id ?? null,
    );

    const [formatted] = await formatOrders(db, [created]);
    return c.json({ order: formatted }, 201);
  });

  router.get('/orders/:order', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [order] = await db
      .select()
      .from(p2pOrders)
      .where(
        and(
          eq(p2pOrders.id, orderId),
          or(eq(p2pOrders.makerId, user.id), eq(p2pOrders.takerId, user.id)),
        ),
      )
      .limit(1);

    if (!order) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [formatted] = await formatOrders(db, [order]);
    return c.json({ order: formatted });
  });

  router.post(
    '/orders/:order/deposit-hash',
    rateLimitMiddleware('wallet-refresh', 20, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Order not found.' }, 404);
      }

      const [order] = await db
        .select()
        .from(p2pOrders)
        .where(eq(p2pOrders.id, orderId))
        .limit(1);

      if (!order) {
        return c.json({ message: 'Order not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ tx_hash: z.string().min(1).max(66) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const orderService = new P2POrderService(db, resolver);
      const ledgerService = new LedgerService(db);
      const depositService = new EscrowDepositService(
        db,
        resolver,
        gateway,
        orderService,
        ledgerService,
        c.env.JOBS_QUEUE,
      );

      const deposit = await depositService.submitHintAndVerify(order, user, input.tx_hash);
      const [freshOrder] = await db.select().from(p2pOrders).where(eq(p2pOrders.id, order.id)).limit(1);
      const [formatted] = await formatOrders(db, freshOrder ? [freshOrder] : [order]);

      return c.json({
        deposit: serializeEscrowDeposit(deposit),
        order: formatted,
      });
    },
  );

  router.post('/orders/:order/cancel', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const orderService = new P2POrderService(db, resolver);
    const updated = await orderService.cancelBeforeDeposit(orderId, user);
    const [formatted] = await formatOrders(db, [updated]);

    return c.json({ order: formatted });
  });

  router.post('/orders/:order/payment-sent', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const input = parseOrThrow422(
      z.object({
        payment_reference: z.string().trim().min(1).max(128),
        evidence_path: z.string().max(255).optional().nullable(),
        notes: z.string().max(500).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const resolver = await SettingsResolver.load(db, c.env);
    const orderService = new P2POrderService(db, resolver);
    const updated = await orderService.markPaymentSent(
      orderId,
      user,
      input.payment_reference,
      input.evidence_path ?? null,
      input.notes ?? null,
    );

    const [formatted] = await formatOrders(db, [updated]);
    return c.json({ order: formatted });
  });

  router.post('/orders/:order/confirm-release', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [order] = await db
      .select()
      .from(p2pOrders)
      .where(eq(p2pOrders.id, orderId))
      .limit(1);

    if (!order) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const orderService = new P2POrderService(db, resolver);
    const ledgerService = new LedgerService(db);
    const releaseService = new EscrowReleaseService(
      db,
      resolver,
      gateway,
      ledgerService,
      orderService,
      c.env.JOBS_QUEUE,
    );

    const idempotencyKey =
      c.req.header('X-Idempotency-Key')?.trim() || `customer_release:${order.id}:${user.id}`;

    const release = await releaseService.confirmPaymentAndRelease(
      order,
      CUSTOMER_TOKENABLE_TYPE,
      user.id,
      idempotencyKey,
      { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
    );

    const [freshOrder] = await db.select().from(p2pOrders).where(eq(p2pOrders.id, order.id)).limit(1);
    const [formatted] = await formatOrders(db, freshOrder ? [freshOrder] : [order]);

    return c.json({
      release: serializeEscrowRelease(release),
      order: formatted,
    });
  });

  router.post('/orders/:order/disputes', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [order] = await db
      .select()
      .from(p2pOrders)
      .where(eq(p2pOrders.id, orderId))
      .limit(1);

    if (!order) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const input = parseOrThrow422(
      z.object({
        reason_code: z.string().trim().min(1).max(64),
        description: z.string().trim().min(10).max(2000),
      }),
      await readJsonBody(c),
    );

    const resolver = await SettingsResolver.load(db, c.env);
    const orderService = new P2POrderService(db, resolver);
    const disputeService = new DisputeService(db, orderService);
    const dispute = await disputeService.open(order, user, input.reason_code, input.description);

    return c.json({ dispute: serializeDispute(dispute) }, 201);
  });

  router.get('/orders/:order/messages', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [order] = await db
      .select({ id: p2pOrders.id })
      .from(p2pOrders)
      .where(
        and(
          eq(p2pOrders.id, orderId),
          or(eq(p2pOrders.makerId, user.id), eq(p2pOrders.takerId, user.id)),
        ),
      )
      .limit(1);

    if (!order) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const msgs = await db
      .select()
      .from(p2pOrderMessages)
      .where(eq(p2pOrderMessages.orderId, order.id))
      .orderBy(asc(p2pOrderMessages.id));

    return c.json({
      messages: msgs.map((m) => ({
        id: m.id,
        order_id: m.orderId,
        sender_type: m.senderType,
        sender_id: m.senderId,
        body: m.body,
        created_at: m.createdAt ? m.createdAt.toISOString() : null,
      })),
    });
  });

  router.post('/orders/:order/messages', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const [order] = await db
      .select({ id: p2pOrders.id })
      .from(p2pOrders)
      .where(
        and(
          eq(p2pOrders.id, orderId),
          or(eq(p2pOrders.makerId, user.id), eq(p2pOrders.takerId, user.id)),
        ),
      )
      .limit(1);

    if (!order) {
      return c.json({ message: 'Order not found.' }, 404);
    }

    const input = parseOrThrow422(
      z.object({ body: z.string().trim().min(1).max(2000) }),
      await readJsonBody(c),
    );

    const [msg] = await db
      .insert(p2pOrderMessages)
      .values({
        orderId: order.id,
        senderType: CUSTOMER_TOKENABLE_TYPE,
        senderId: user.id,
        body: input.body.trim(),
        createdAt: new Date(),
      })
      .returning();

    return c.json(
      {
        message: msg
          ? {
              id: msg.id,
              order_id: msg.orderId,
              sender_type: msg.senderType,
              sender_id: msg.senderId,
              body: msg.body,
              created_at: msg.createdAt.toISOString(),
            }
          : null,
      },
      201,
    );
  });

  return router;
}
