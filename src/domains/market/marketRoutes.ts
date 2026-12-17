import { Hono } from 'hono';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import type { WorkerEnv } from '../../env';
import { getDb, type AppVariables } from '../../middleware/context';
import { MarketDataService } from './marketService';

export function createPublicMarketRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/indicators', async (c) => {
    const db = getDb(c);
    const windowParam = c.req.query('window') === '7d' ? '7d' : '24h';
    const resolver = await SettingsResolver.load(db, c.env);
    const market = new MarketDataService(db, resolver, c.env.VENANCE_CACHE, c.env.APP_ENV);
    return c.json(await market.getCachedIndicators(windowParam));
  });

  router.get('/history', async (c) => {
    const db = getDb(c);
    const windowParam = c.req.query('window') === '7d' ? '7d' : '24h';
    const limit = Number.parseInt(c.req.query('limit') ?? '48', 10);
    const resolver = await SettingsResolver.load(db, c.env);
    const market = new MarketDataService(db, resolver, c.env.VENANCE_CACHE, c.env.APP_ENV);

    return c.json({
      window: windowParam,
      snapshots: await market.getHistoricalSnapshots(
        windowParam,
        Number.isFinite(limit) ? limit : 48,
      ),
    });
  });

  return router;
}
