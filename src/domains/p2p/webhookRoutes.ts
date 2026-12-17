import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { PaystackPaymentGateway } from '../../clients/paystack';
import { loans, storeOrders, users } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { getDb, type AppVariables } from '../../middleware/context';
import { CollateralLoanService } from '../lending/earnLendingService';
import { StoreOrderService } from '../store/storeService';

export interface PaystackChargeSuccessHandler {
  onStoreOrderCharge?: (orderId: number, reference: string) => Promise<void>;
  onLoanRepaymentCharge?: (
    loanId: number,
    amountKobo: number,
    reference: string,
  ) => Promise<void>;
}

export function createPaystackWebhookRoutes(handlers: PaystackChargeSuccessHandler = {}) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.post('/paystack', rateLimitMiddleware('webhook-inbound', 60, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = new PaystackPaymentGateway(resolver, c.env);

    const rawBody = await c.req.text();
    const signature = c.req.header('X-Paystack-Signature') ?? '';

    if (!(await gateway.verifyWebhookSignature(rawBody, signature))) {
      return c.json({ message: 'Invalid Paystack webhook signature.' }, 401);
    }

    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return c.json({ status: 'acknowledged' });
    }

    const event = String(parsed.event ?? '');
    const data =
      parsed.data && typeof parsed.data === 'object'
        ? (parsed.data as Record<string, unknown>)
        : null;

    if (event === 'charge.success' && data) {
      const reference = String(data.reference ?? '');
      const metadata =
        data.metadata && typeof data.metadata === 'object'
          ? (data.metadata as Record<string, unknown>)
          : {};
      const domain = String(metadata.domain ?? '');

      if (domain === 'store_order' && metadata.store_order_id) {
        const orderId = Number(metadata.store_order_id);
        if (Number.isFinite(orderId) && orderId > 0 && reference) {
          if (handlers.onStoreOrderCharge) {
            await handlers.onStoreOrderCharge(orderId, reference);
          } else {
            const [order] = await db
              .select()
              .from(storeOrders)
              .where(eq(storeOrders.id, orderId))
              .limit(1);
            if (order) {
              const [user] = await db
                .select()
                .from(users)
                .where(eq(users.id, order.userId))
                .limit(1);
              if (user) {
                const storeService = new StoreOrderService(
                  db,
                  resolver,
                  c.env,
                  c.env.VENANCE_CACHE,
                );
                await storeService.payWithNgn(
                  user,
                  order,
                  `paystack_webhook_${reference}`,
                  reference,
                );
              }
            }
          }
        }
      } else if (domain === 'loan_repayment' && metadata.loan_id) {
        const loanId = Number(metadata.loan_id);
        const amountKobo = Number(data.amount ?? 0);
        if (Number.isFinite(loanId) && loanId > 0 && amountKobo > 0 && reference) {
          if (handlers.onLoanRepaymentCharge) {
            await handlers.onLoanRepaymentCharge(loanId, amountKobo, reference);
          } else {
            const [loan] = await db
              .select()
              .from(loans)
              .where(eq(loans.id, loanId))
              .limit(1);
            if (loan) {
              const [user] = await db
                .select()
                .from(users)
                .where(eq(users.id, loan.userId))
                .limit(1);
              if (user) {
                const loanService = new CollateralLoanService(
                  db,
                  resolver,
                  c.env,
                  c.env.VENANCE_CACHE,
                );
                await loanService.repayLoan(
                  user,
                  loan,
                  amountKobo,
                  `paystack_webhook_${reference}`,
                  reference,
                );
              }
            }
          }
        }
      }
    }

    return c.json({ status: 'acknowledged' });
  });

  return router;
}
