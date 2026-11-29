import { api } from '@/lib/axios';
import { SavedItem } from '@/store/useMyListStore';
import { isFutureDate } from '@/lib/dateUtils';

export type MyListSortBy =
  | 'recent'
  | 'rating_desc'
  | 'rating_asc'
  | 'release_date_desc'
  | 'release_date_asc'
  | 'title_asc'
  | 'title_desc';

export interface MyListCounts {
  all: number;
  plan_to_watch: number;
  upcoming: number;
  watching: number;
  completed: number;
  dropped: number;
  favorites: number;
  base_total: number;
  rated: number;
  unrated: number;
  up_to_date: number;
  pending: number;
  has_series: boolean;
}

export interface MyListPaginatedResponse {
  items: SavedItem[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
  has_more: boolean;
  sort_by: MyListSortBy;
  counts: MyListCounts;
}

export interface FetchMyListPageParams {
  page?: number;
  pageSize?: number;
  sortBy?: MyListSortBy;
  mediaType?: 'all' | 'movie' | 'tv';
  status?: 'all' | 'plan_to_watch' | 'watching' | 'completed' | 'dropped' | 'upcoming';
  favorites?: boolean;
  ratingFilter?: 'all' | 'rated' | 'unrated';
  progressFilter?: 'all' | 'up_to_date' | 'pending';
  search?: string;
}

interface RawListItemMedia {
  tmdb_id?: number | string;
  media_type?: string;
  title?: string;
  poster_path?: string;
  backdrop_path?: string;
  release_date?: string | null;
}

interface RawListItem {
  id?: string | number;
  tmdb_id?: number | string;
  status?: SavedItem['status'];
  rating?: number;
  rewatch_count?: number;
  is_favorite?: boolean;
  media_type?: string;
  title?: string;
  poster_path?: string;
  backdrop_path?: string;
  last_watched_at?: string;
  created_at?: string | null;
  updated_at?: string | null;
  release_date?: string | null;
  is_up_to_date?: boolean | null;
  next_episode?: SavedItem['next_episode'];
  media?: RawListItemMedia | null;
}

function normalizeRawListItem(item: RawListItem): SavedItem | null {
  if (!item || typeof item !== 'object') return null;
  const rawTmdbId = item.media?.tmdb_id ?? item.tmdb_id;
  const parsedTmdbId = typeof rawTmdbId === 'string' ? parseInt(rawTmdbId, 10) : Number(rawTmdbId);
  const tmdbId =
    !isNaN(parsedTmdbId) && parsedTmdbId > 0
      ? parsedTmdbId
      : typeof item.id === 'number'
      ? item.id
      : undefined;

  if (!tmdbId) return null;

  const mediaType: 'movie' | 'tv' =
    (item.media?.media_type || item.media_type) === 'tv' ? 'tv' : 'movie';

  const saved: SavedItem = {
    id: item.id?.toString() || String(tmdbId),
    tmdb_id: tmdbId,
    status: item.status || 'plan_to_watch',
    rating: item.rating,
    rewatch_count: item.rewatch_count ?? 0,
    is_favorite: Boolean(item.is_favorite),
    media_type: mediaType,
    title: item.media?.title || item.title || 'Título Desconhecido',
    poster_path: item.media?.poster_path || item.poster_path,
    backdrop_path: item.media?.backdrop_path || item.backdrop_path,
    last_watched_at: item.last_watched_at,
    created_at: item.created_at ?? null,
    updated_at: item.updated_at ?? null,
    release_date: item.media?.release_date ?? item.release_date ?? null,
    is_up_to_date: item.is_up_to_date !== undefined ? item.is_up_to_date : null,
    next_episode: item.next_episode || null,
  };

  if (
    saved.media_type === 'tv' &&
    saved.next_episode?.air_date &&
    !isFutureDate(saved.next_episode.air_date)
  ) {
    return {
      ...saved,
      is_up_to_date: false,
      next_episode: {
        ...saved.next_episode,
        is_released: true,
      },
    };
  }

  return saved;
}

export async function fetchMyListPage(
  params: FetchMyListPageParams,
  signal?: AbortSignal
): Promise<MyListPaginatedResponse> {
  const query: Record<string, string | number | boolean> = {
    page: params.page ?? 1,
    page_size: params.pageSize ?? 24,
    sort_by: params.sortBy ?? 'recent',
  };

  if (params.mediaType && params.mediaType !== 'all') {
    query.media_type = params.mediaType;
  }
  if (params.status && params.status !== 'all') {
    query.status = params.status;
  }
  if (params.favorites) {
    query.favorites = true;
  }
  if (params.ratingFilter && params.ratingFilter !== 'all') {
    query.rating_filter = params.ratingFilter;
  }
  if (params.progressFilter && params.progressFilter !== 'all') {
    query.progress_filter = params.progressFilter;
  }
  if (params.search && params.search.trim()) {
    query.search = params.search.trim();
  }

  const res = await api.get('/api/my-list/paginated', {
    params: query,
    signal,
  });

  const data = res.data;
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items: SavedItem[] = [];
  for (const raw of rawItems) {
    const normalized = normalizeRawListItem(raw);
    if (normalized) items.push(normalized);
  }

  return {
    items,
    total: Number(data?.total ?? items.length),
    page: Number(data?.page ?? params.page ?? 1),
    page_size: Number(data?.page_size ?? params.pageSize ?? 24),
    total_pages: Number(data?.total_pages ?? 0),
    has_more: Boolean(data?.has_more),
    sort_by: (data?.sort_by as MyListSortBy) ?? (params.sortBy ?? 'recent'),
    counts: {
      all: Number(data?.counts?.all ?? 0),
      plan_to_watch: Number(data?.counts?.plan_to_watch ?? 0),
      upcoming: Number(data?.counts?.upcoming ?? 0),
      watching: Number(data?.counts?.watching ?? 0),
      completed: Number(data?.counts?.completed ?? 0),
      dropped: Number(data?.counts?.dropped ?? 0),
      favorites: Number(data?.counts?.favorites ?? 0),
      base_total: Number(data?.counts?.base_total ?? 0),
      rated: Number(data?.counts?.rated ?? 0),
      unrated: Number(data?.counts?.unrated ?? 0),
      up_to_date: Number(data?.counts?.up_to_date ?? 0),
      pending: Number(data?.counts?.pending ?? 0),
      has_series: Boolean(data?.counts?.has_series),
    },
  };
}
