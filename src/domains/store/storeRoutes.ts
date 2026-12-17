import { count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import { providerTransactions, storeOrders, storeProducts } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { constantTimeEqual, hmacHex } from '../../lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  serializeStoreOrder,
  StoreOrderService,
} from './storeService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createPublicStoreRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/store/products', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
    return c.json(await service.catalogue());
  });

  router.post(
    '/webhooks/store/:provider',
    rateLimitMiddleware('webhook-inbound', 60, 60),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const secret = (await resolver.secret('store_webhook_secret', '')).trim();
      const isProd = (c.env.APP_ENV ?? 'local').toLowerCase() === 'production';

      if (!secret && isProd) {
        return c.json({ message: 'Store webhook verification secret is not configured.' }, 503);
      }

      const rawBody = await c.req.text();
      if (secret !== '') {
        const signature = c.req.header('X-Store-Webhook-Signature') ?? '';
        const expected = await hmacHex('SHA-256', secret, rawBody);
        if (!constantTimeEqual(expected, signature)) {
          return c.json({ message: 'Invalid store webhook signature.' }, 401);
        }
      }

      let bodyObj: Record<string, unknown> = {};
      try {
        bodyObj = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        bodyObj = {};
      }

      const input = parseOrThrow422(
        z.object({
          request_reference: z.string().max(64).optional(),
          provider_transaction_id: z.string().max(128).optional(),
          status: z.string().min(1).max(32),
          reason: z.string().max(255).optional().nullable(),
          receipt: z.record(z.unknown()).optional(),
        }),
        bodyObj,
      );

      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      const order = await service.handleWebhookCallback(c.req.param('provider'), input);
      return c.json({ order });
    },
  );

  return router;
}

export function createCustomerStoreRoutes(
  gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway,
) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireCustomerAuth, requireCustomerActive);

  router.post('/orders', rateLimitMiddleware('financial-write', 30, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        product_id: z.coerce.number().int().positive(),
        denomination_kobo: z.coerce.number().int().min(100),
        quantity: z.coerce.number().int().min(1).max(10).optional(),
        payment_method: z.enum(['very_escrow', 'ngn']),
        recipient_identifier: z.string().trim().min(4).max(160),
        idempotency_key: z.string().min(4).max(128).optional(),
      }),
      await readJsonBody(c),
    );

    const [product] = await db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.id, input.product_id))
      .limit(1);
    if (!product) {
      return c.json({ message: 'Store product not found.' }, 404);
    }

    const key =
      c.req.header('X-Idempotency-Key')?.trim() || input.idempotency_key || '';

    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE, gateway);

    const { order, product: prod } = await service.createOrder(
      user,
      product,
      input.denomination_kobo,
      input.quantity ?? 1,
      input.payment_method,
      input.recipient_identifier,
      key,
    );

    return c.json({ order: serializeStoreOrder(order, prod) }, 201);
  });

  router.get('/orders', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

    const [totalRow] = await db
      .select({ n: count() })
      .from(storeOrders)
      .where(eq(storeOrders.userId, user.id));

    const rows = await db
      .select({ order: storeOrders, product: storeProducts })
      .from(storeOrders)
      .leftJoin(storeProducts, eq(storeProducts.id, storeOrders.productId))
      .where(eq(storeOrders.userId, user.id))
      .orderBy(desc(storeOrders.id))
      .limit(perPage)
      .offset(offset);

    const items = [];
    for (const { order, product } of rows) {
      const txs = await db
        .select()
        .from(providerTransactions)
        .where(eq(providerTransactions.orderId, order.id));
      items.push(serializeStoreOrder(order, product ?? null, txs));
    }

    return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
  });

  router.get('/orders/:order', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const orderId = Number.parseInt(c.req.param('order'), 10);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return c.json({ message: 'Store order not found.' }, 404);
    }

    const [order] = await db
      .select()
      .from(storeOrders)
      .where(eq(storeOrders.id, orderId))
      .limit(1);
    if (!order) {
      return c.json({ message: 'Store order not found.' }, 404);
    }
    if (order.userId !== user.id) {
      return c.json({ message: 'You do not own this store order.' }, 403);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
    return c.json({ order: await service.loadOrderWithRelations(order.id) });
  });

  router.post(
    '/orders/:order/pay-ngn/initialize',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const [order] = await db
        .select()
        .from(storeOrders)
        .where(eq(storeOrders.id, orderId))
        .limit(1);
      if (!order) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({ payment: await service.initializeNgnPayment(user, order) });
    },
  );

  router.post(
    '/orders/:order/pay-ngn',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const [order] = await db
        .select()
        .from(storeOrders)
        .where(eq(storeOrders.id, orderId))
        .limit(1);
      if (!order) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          idempotency_key: z.string().min(4).max(128).optional(),
          payment_reference: z.string().max(128).optional().nullable(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() || input.idempotency_key || '';
      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        order: await service.payWithNgn(
          user,
          order,
          key,
          input.payment_reference ?? null,
        ),
      });
    },
  );

  router.post(
    '/orders/:order/deposit-hash',
    rateLimitMiddleware('wallet-refresh', 20, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const [order] = await db
        .select()
        .from(storeOrders)
        .where(eq(storeOrders.id, orderId))
        .limit(1);
      if (!order) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ tx_hash: z.string().length(66) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE, gateway);
      return c.json({
        order: await service.submitVeryDepositHash(user, order, input.tx_hash),
      });
    },
  );

  return router;
}
