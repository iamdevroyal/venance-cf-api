import { asc, count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { storeOrders, storeProducts } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireStaffAuth, requireStaffRoles } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  serializeStoreOrder,
  serializeStoreProduct,
  StoreConfigService,
  StoreOrderService,
} from './storeService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createStoreAdminRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  router.get(
    '/store/config',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      return c.json({ config: new StoreConfigService(db, resolver, c.env).current() });
    },
  );

  router.patch('/store/config', requireStaffRoles('admin', 'super_admin'), async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    const input = parseOrThrow422(
      z.object({
        enabled: z.boolean().optional(),
        fee_bps: z.coerce.number().int().min(0).max(1000).optional(),
        min_kyc_tier: z.coerce.number().int().min(0).max(3).optional(),
        payment_ttl_minutes: z.coerce.number().int().min(5).max(120).optional(),
        max_order_kobo: z.coerce.number().int().min(10_000).max(500_000_000).optional(),
        reason: z.string().trim().min(5).max(255),
      }),
      await readJsonBody(c),
    );

    const { reason, ...updates } = input;
    const resolver = await SettingsResolver.load(db, c.env);
    return c.json({
      config: await new StoreConfigService(db, resolver, c.env).updateSettings(
        updates,
        staff,
        reason,
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      ),
    });
  });

  router.get(
    '/store/products',
    requireStaffRoles('support_agent', 'finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const products = await db
        .select()
        .from(storeProducts)
        .orderBy(asc(storeProducts.category), asc(storeProducts.name));

      return c.json({ products: products.map(serializeStoreProduct) });
    },
  );

  router.post('/store/products', requireStaffRoles('admin', 'super_admin'), async (c) => {
    const db = getDb(c);
    const input = parseOrThrow422(
      z
        .object({
          code: z.string().trim().min(1).max(64),
          provider_code: z.enum(['vtpass', 'reloadly', 'sandbox']),
          provider_product_code: z.string().trim().min(1).max(96),
          category: z.enum(['airtime', 'data', 'gift_card', 'digital']),
          name: z.string().trim().min(1).max(160),
          description: z.string().max(500).optional().nullable(),
          denomination_type: z.enum(['fixed', 'range']),
          min_amount_kobo: z.coerce.number().int().min(100),
          max_amount_kobo: z.coerce.number().int().min(100),
          fixed_amount_kobo: z.coerce.number().int().min(100).optional().nullable(),
          accepts_very: z.boolean().optional(),
          accepts_ngn: z.boolean().optional(),
          is_active: z.boolean().optional(),
        })
        .refine((v) => v.max_amount_kobo >= v.min_amount_kobo, {
          message: 'max_amount_kobo must be greater than or equal to min_amount_kobo.',
          path: ['max_amount_kobo'],
        }),
      await readJsonBody(c),
    );

    const now = new Date();
    const [existing] = await db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.code, input.code))
      .limit(1);

    let product;
    if (existing) {
      [product] = await db
        .update(storeProducts)
        .set({
          providerCode: input.provider_code,
          providerProductCode: input.provider_product_code,
          category: input.category,
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
          denominationType: input.denomination_type,
          minAmountKobo: input.min_amount_kobo,
          maxAmountKobo: input.max_amount_kobo,
          ...(input.fixed_amount_kobo !== undefined
            ? { fixedAmountKobo: input.fixed_amount_kobo }
            : {}),
          ...(input.accepts_very !== undefined ? { acceptsVery: input.accepts_very } : {}),
          ...(input.accepts_ngn !== undefined ? { acceptsNgn: input.accepts_ngn } : {}),
          ...(input.is_active !== undefined ? { isActive: input.is_active } : {}),
          updatedAt: now,
        })
        .where(eq(storeProducts.id, existing.id))
        .returning();
    } else {
      [product] = await db
        .insert(storeProducts)
        .values({
          code: input.code,
          providerCode: input.provider_code,
          providerProductCode: input.provider_product_code,
          category: input.category,
          name: input.name,
          description: input.description ?? null,
          denominationType: input.denomination_type,
          minAmountKobo: input.min_amount_kobo,
          maxAmountKobo: input.max_amount_kobo,
          fixedAmountKobo: input.fixed_amount_kobo ?? null,
          acceptsVery: input.accepts_very ?? true,
          acceptsNgn: input.accepts_ngn ?? true,
          isActive: input.is_active ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    }

    return c.json({ product: serializeStoreProduct(product!) }, 201);
  });

  router.post(
    '/store/float/adjust',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const input = parseOrThrow422(
        z.object({
          operation: z.enum(['deposit', 'withdraw']),
          amount_kobo: z.coerce.number().int().min(100),
          reason: z.string().trim().min(5).max(255),
          idempotency_key: z.string().min(4).max(128).optional(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `store_float_${randomHex(6)}`;

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json(
        await service.adjustProviderFloat(
          input.operation,
          input.amount_kobo,
          staff,
          input.reason,
          key,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      );
    },
  );

  router.get(
    '/store/orders',
    requireStaffRoles('support_agent', 'finance_operator', 'dispute_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = status !== '' ? eq(storeOrders.status, status) : undefined;
      const [totalRow] = await db.select({ n: count() }).from(storeOrders).where(whereClause);

      const rows = await db
        .select({ order: storeOrders, product: storeProducts })
        .from(storeOrders)
        .leftJoin(storeProducts, eq(storeProducts.id, storeOrders.productId))
        .where(whereClause)
        .orderBy(desc(storeOrders.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ order, product }) =>
        serializeStoreOrder(order, product ?? null),
      );
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/store/orders/:order/requery',
    requireStaffRoles('support_agent', 'finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({ order: await service.reconcileTimeoutTransaction(orderId) });
    },
  );

  router.post(
    '/store/orders/:order/refund',
    requireStaffRoles('finance_operator', 'dispute_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const orderId = Number.parseInt(c.req.param('order'), 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return c.json({ message: 'Store order not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          reason: z.string().trim().min(5).max(255),
          idempotency_key: z.string().min(4).max(128).optional(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `store_refund_${orderId}`;

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        order: await service.processRefund(orderId, staff, input.reason, key, {
          ipAddress: c.get('clientIp'),
          userAgent: c.get('userAgent'),
        }),
      });
    },
  );

  router.post(
    '/store/reconcile',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const service = new StoreOrderService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json(await service.reconcile());
    },
  );

  return router;
}
