import type {
  ExecutionContext,
  MessageBatch,
  ScheduledController,
} from '@cloudflare/workers-types';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ZodError } from 'zod';
import type { SettingsResolver } from './catalog/settingsCatalog';
import type { BlockchainGateway } from './clients/verychainRpc';
import { createStaffAuthRoutes } from './domains/admin/staffAuthRoutes';
import { createStaffOpsRoutes } from './domains/admin/staffOpsRoutes';
import { createEscrowAdminRoutes } from './domains/escrow/escrowAdminRoutes';
import { createCustomerAuthRoutes } from './domains/identity/customerRoutes';
import {
  createCustomerEarnLendingRoutes,
  createPublicEarnRoutes,
} from './domains/lending/earnLendingRoutes';
import { createLendingAdminRoutes } from './domains/lending/lendingAdminRoutes';
import { createPublicMarketRoutes } from './domains/market/marketRoutes';
import { createCustomerP2PRoutes, createPublicP2PRoutes } from './domains/p2p/p2pRoutes';
import { createPayoutAccountRoutes } from './domains/p2p/payoutRoutes';
import { createPaystackWebhookRoutes } from './domains/p2p/webhookRoutes';
import { createStoreAdminRoutes } from './domains/store/storeAdminRoutes';
import { createCustomerStoreRoutes, createPublicStoreRoutes } from './domains/store/storeRoutes';
import { createSwapAdminRoutes } from './domains/swaps/swapAdminRoutes';
import { createSwapRoutes } from './domains/swaps/swapRoutes';
import { createWalletRoutes } from './domains/wallets/walletRoutes';
import { isOriginAllowed, type WorkerEnv } from './env';
import { handleCronTick } from './jobs/cronHandler';
import type { WorkerJobFactories } from './jobs/jobHandlers';
import { handleQueueBatch } from './jobs/queueConsumer';
import type { VenanceQueueMessage } from './jobs/queueMessages';
import { resolveCustodyAddresses } from './lib/custody';
import { AppHttpError, formatZodErrors } from './lib/validation';
import { attachRequestContext, getDb, type AppVariables } from './middleware/context';

export interface CreateAppOptions {
  blockchainGatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  app.use(
    '/api/*',
    cors({
      origin: (origin, c) => isOriginAllowed(origin, c.env) ?? '',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'X-Request-Id',
        'X-Idempotency-Key',
        'Accept',
      ],
      exposeHeaders: ['X-Request-Id'],
      maxAge: 600,
    }),
  );

  app.use('*', attachRequestContext());

  app.onError((err, c) => {
    if (err instanceof AppHttpError) {
      return c.json(
        err.errors ? { message: err.message, errors: err.errors } : { message: err.message },
        err.status as 400 | 401 | 403 | 404 | 409 | 422 | 423 | 429 | 500 | 503,
      );
    }

    if (err instanceof ZodError) {
      return c.json(formatZodErrors(err), 422);
    }

    if ((c.env.APP_ENV ?? 'local') !== 'production') {
      console.error('Unhandled Worker error:', err);
    }

    return c.json(
      {
        message: 'Internal server error.',
        request_id: c.get('requestId'),
      },
      500,
    );
  });

  const v1 = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  v1.get('/health', async (c) => {
    let dbOk = false;
    let cacheOk = false;
    let custodyOk = false;

    try {
      const db = getDb(c);
      await db.execute(sql`SELECT 1`);
      dbOk = true;

      const custody = await resolveCustodyAddresses(db, c.env);
      custodyOk = custody.strictlySegregated;
    } catch {
      dbOk = false;
      custodyOk = false;
    }

    try {
      if (c.env.VENANCE_CACHE) {
        const sentinelKey = 'health:sentinel';
        const existing = await c.env.VENANCE_CACHE.get(sentinelKey);
        if (existing === 'ok') {
          cacheOk = true;
        } else {
          await c.env.VENANCE_CACHE.put(sentinelKey, 'ok', { expirationTtl: 86_400 });
          cacheOk = (await c.env.VENANCE_CACHE.get(sentinelKey)) === 'ok';
        }
      } else {
        cacheOk = (c.env.APP_ENV ?? 'local') !== 'production' ? dbOk : false;
      }
    } catch {
      cacheOk = false;
    }

    const ready = dbOk && cacheOk && custodyOk;

    return c.json(
      {
        status: ready ? 'ok' : 'degraded',
        checks: {
          database: dbOk,
          cache: cacheOk,
          segregated_custody: custodyOk,
        },
        timestamp: new Date().toISOString(),
      },
      ready ? 200 : 503,
    );
  });

  v1.route('/p2p', createPublicP2PRoutes());
  v1.route('/market', createPublicMarketRoutes());
  v1.route('/swaps', createSwapRoutes());
  v1.route('/', createPublicStoreRoutes());
  v1.route('/earn', createPublicEarnRoutes());
  v1.route('/webhooks', createPaystackWebhookRoutes());
  v1.route('/', createCustomerAuthRoutes());
  v1.route('/wallets', createWalletRoutes(options.blockchainGatewayFactory));
  v1.route('/payout-accounts', createPayoutAccountRoutes());
  v1.route('/p2p', createCustomerP2PRoutes(options.blockchainGatewayFactory));
  v1.route('/store', createCustomerStoreRoutes(options.blockchainGatewayFactory));
  v1.route('/', createCustomerEarnLendingRoutes(options.blockchainGatewayFactory));
  v1.route('/admin/auth', createStaffAuthRoutes());
  v1.route('/admin', createStaffOpsRoutes());
  v1.route('/admin', createEscrowAdminRoutes(options.blockchainGatewayFactory));
  v1.route('/admin', createSwapAdminRoutes());
  v1.route('/admin', createStoreAdminRoutes());
  v1.route('/admin', createLendingAdminRoutes(options.blockchainGatewayFactory));

  app.route('/api/v1', v1);

  app.notFound((c) => c.json({ message: 'Not Found' }, 404));

  return app;
}

export interface WorkerHandlerOptions extends CreateAppOptions, WorkerJobFactories {}

export function createWorkerHandler(options: WorkerHandlerOptions = {}) {
  const app = createApp(options);

  return {
    fetch: app.fetch,
    async scheduled(
      controller: ScheduledController,
      env: WorkerEnv,
      ctx: ExecutionContext,
    ) {
      ctx.waitUntil(handleCronTick(controller.cron, env, options));
    },
    async queue(
      batch: MessageBatch<VenanceQueueMessage>,
      env: WorkerEnv,
    ) {
      await handleQueueBatch(batch, env, options);
    },
  };
}

export default createWorkerHandler();
