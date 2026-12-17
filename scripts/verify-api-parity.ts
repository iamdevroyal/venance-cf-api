import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../src/index';

function normalizePath(path: string): string {
  return path
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .replace(/\{([^}]+)\}/g, ':param')
    .replace(/:([a-zA-Z0-9_]+)/g, ':param');
}

export function extractLaravelApiRoutes(apiPhpPath: string): Set<string> {
  const source = readFileSync(apiPhpPath, 'utf8');
  const expectedSet = new Set<string>();
  const prefixStack: Array<{ prefix: string; depth: number }> = [];
  let braceDepth = 0;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    const prefixMatch = trimmed.match(/Route::prefix\(['"]([^'"]+)['"]\)/);
    if (prefixMatch) {
      const openCount = (line.match(/\{/g) ?? []).length;
      const closeCount = (line.match(/\}/g) ?? []).length;
      braceDepth += openCount - closeCount;
      prefixStack.push({ prefix: prefixMatch[1]!.replace(/^\/|\/$/g, ''), depth: braceDepth });
      continue;
    }

    const routeMatch = trimmed.match(/Route::(get|post|patch|put|delete)\(\s*['"]([^'"]*)['"]/i);
    if (routeMatch) {
      const method = routeMatch[1]!.toUpperCase();
      const segment = routeMatch[2]!.replace(/^\/|\/$/g, '');
      const prefixes = prefixStack.map((p) => p.prefix).filter(Boolean);
      const fullPath = normalizePath(`/api/${[...prefixes, segment].filter(Boolean).join('/')}`);
      if (fullPath.startsWith('/api/v1')) {
        expectedSet.add(`${method} ${fullPath}`);
      }
    }

    const openCount = (line.match(/\{/g) ?? []).length;
    const closeCount = (line.match(/\}/g) ?? []).length;
    braceDepth += openCount - closeCount;
    while (prefixStack.length > 0 && braceDepth < prefixStack[prefixStack.length - 1]!.depth) {
      prefixStack.pop();
    }
  }

  return expectedSet;
}

export function extractWorkersApiRoutes(): Set<string> {
  const app = createApp();
  const actualSet = new Set<string>();

  for (const route of app.routes) {
    const method = route.method.toUpperCase();
    if (method === 'ALL' || method === 'HEAD' || method === 'OPTIONS') continue;
    const path = normalizePath(route.path);
    if (!path.startsWith('/api/v1')) continue;
    actualSet.add(`${method} ${path}`);
  }

  return actualSet;
}

function main(): void {
  const expectedSet = extractLaravelApiRoutes(resolve(process.cwd(), '../api/routes/api.php'));
  const actualSet = extractWorkersApiRoutes();

  const missingInWorkers = [...expectedSet].filter((item) => !actualSet.has(item)).sort();
  const extraInWorkers = [...actualSet].filter((item) => !expectedSet.has(item)).sort();

  console.log(
    `API parity check: laravel_routes=${expectedSet.size}, workers_routes=${actualSet.size}, missing=${missingInWorkers.length}, extra=${extraInWorkers.length}`,
  );

  if (missingInWorkers.length > 0) {
    console.error('MISSING in workers-api:', missingInWorkers);
    process.exitCode = 1;
  }
  if (extraInWorkers.length > 0) {
    console.log('EXTRA in workers-api:', extraInWorkers);
  }
}

const isCli =
  process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/verify-api-parity.ts') ?? false;
if (isCli) {
  main();
}
