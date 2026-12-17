export interface PaginatedResult<T> {
  data: T[];
  current_page: number;
  per_page: number;
  total: number;
  last_page: number;
  from: number | null;
  to: number | null;
}

export function normalizePagination(
  pageParam?: string | number | null,
  perPageParam?: string | number | null,
  defaultPerPage = 25,
  maxPerPage = 100,
): { page: number; perPage: number; offset: number } {
  const rawPage = typeof pageParam === 'number' ? pageParam : Number.parseInt(String(pageParam ?? '1'), 10);
  const rawPerPage =
    typeof perPageParam === 'number'
      ? perPageParam
      : Number.parseInt(String(perPageParam ?? String(defaultPerPage)), 10);

  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const perPage =
    Number.isFinite(rawPerPage) && rawPerPage > 0
      ? Math.min(rawPerPage, maxPerPage)
      : defaultPerPage;

  return {
    page,
    perPage,
    offset: (page - 1) * perPage,
  };
}

export function buildPaginatedResponse<T>(
  items: T[],
  total: number,
  page: number,
  perPage: number,
): PaginatedResult<T> {
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const offset = (page - 1) * perPage;
  const from = items.length > 0 ? offset + 1 : null;
  const to = items.length > 0 ? offset + items.length : null;

  return {
    data: items,
    current_page: page,
    per_page: perPage,
    total,
    last_page: lastPage,
    from,
    to,
  };
}
