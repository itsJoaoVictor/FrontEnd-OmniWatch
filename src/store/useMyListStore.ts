import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api } from '@/lib/axios';
import { resilientFetch } from '@/lib/resilient-fetch';
import { toast } from '@/components/ui/toast';
import { isFutureDate } from '@/lib/dateUtils';
import { useExploreStore } from '@/store/useExploreStore';
import {
  removeUpToDateShowFromCache,
  addUpToDateShowToCache,
  saveCorrectedEpisodesToCache,
  removeCorrectedEpisodeFromCache,
  getCachedSeasonEpisodes,
  resolveAfterWatchingEpisodeSync,
  resolveAfterWatchingEpisodeAsync,
} from '@/lib/seriesCache';

export type ListStatus = 'plan_to_watch' | 'watching' | 'completed' | 'dropped' | 'upcoming';

export interface NextEpisodeData {
  season_number: number;
  episode_number: number;
  name?: string | null;
  air_date?: string | null;
  is_released?: boolean;
}

export interface SavedItem {
  id: string; // internal DB id
  tmdb_id: number;
  status: ListStatus;
  media_type: 'movie' | 'tv';
  title?: string;
  poster_path?: string;
  backdrop_path?: string;
  rating?: number;
  rewatch_count?: number;
  is_favorite?: boolean;
  last_watched_at?: string;
  created_at?: string | null;
  updated_at?: string | null;
  release_date?: string | null;
  is_up_to_date?: boolean | null;
  next_episode?: NextEpisodeData | null;
}

export interface EpisodeProgress {
  season_number: number;
  episode_number: number;
  rating?: number | null;
  rewatch_count?: number;
}

interface MyListStore {
  items: Record<string | number, SavedItem>;
  episodeProgress: Record<number, EpisodeProgress[]>;
  isLoading: boolean;
  listRevision: number;
  hydrateItems: (items: SavedItem[]) => void;
  fetchMyList: (statusFilter?: string) => Promise<void>;
  fetchProgress: (tmdb_id: number) => Promise<void>;
  toggleEpisode: (tmdb_id: number, season: number, episode: number, isWatched: boolean) => Promise<void>;
  addToList: (
    tmdb_id: number,
    media_type: 'movie' | 'tv',
    extra?: {
      title?: string | null;
      poster_path?: string | null;
      backdrop_path?: string | null;
      release_date?: string | null;
      status?: ListStatus;
      is_favorite?: boolean;
    }
  ) => Promise<void>;
  updateStatus: (tmdb_id: number, newStatus: ListStatus) => Promise<void>;
  updateRating: (tmdb_id: number, rating: number) => Promise<void>;
  updateRewatchCount: (tmdb_id: number, rewatchCount: number) => Promise<void>;
  updateEpisodeRating: (tmdb_id: number, season: number, episode: number, rating: number) => Promise<void>;
  updateEpisodeRewatch: (tmdb_id: number, season: number, episode: number, rewatchCount: number) => Promise<void>;
  updateSeasonRewatch: (tmdb_id: number, season: number, rewatchCount: number) => Promise<void>;
  toggleFavorite: (tmdb_id: number) => Promise<void>;
  removeFromList: (tmdb_id: number) => Promise<void>;
  bulkMarkEpisodes: (tmdb_id: number, season: number, episode: number) => Promise<void>;
  toggleSeason: (tmdb_id: number, season: number, episodeCount: number, isWatched: boolean) => Promise<void>;
}

function reconcileTvItemDate(item: SavedItem): SavedItem {
  if (
    item.media_type === 'tv' &&
    item.next_episode?.air_date &&
    !isFutureDate(item.next_episode.air_date)
  ) {
    return {
      ...item,
      is_up_to_date: false,
      next_episode: {
        ...item.next_episode,
        is_released: true,
      },
    };
  }
  return item;
}

function sanitizeItemsMap(
  raw: Record<string | number, SavedItem> | undefined | null
): Record<string | number, SavedItem> {
  if (!raw || typeof raw !== 'object') return {};
  const sanitized: Record<string | number, SavedItem> = {};

  // Passada 1: chaves numéricas canônicas ("95479") têm prioridade
  for (const [key, item] of Object.entries(raw)) {
    if (!item || typeof item !== 'object') continue;
    const tmdbId = Number(item.tmdb_id);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) continue;
    if (key === String(tmdbId)) {
      sanitized[tmdbId] = reconcileTvItemDate(item);
    }
  }

  // Passada 2: recupera chaves polimórficas legadas ("tv_95479", "movie_95479") somente se a canônica não existir
  for (const [, item] of Object.entries(raw)) {
    if (!item || typeof item !== 'object') continue;
    const tmdbId = Number(item.tmdb_id);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) continue;
    if (!sanitized[tmdbId]) {
      sanitized[tmdbId] = reconcileTvItemDate(item);
    }
  }

  return sanitized;
}

let inFlightFetchMyList: Promise<void> | null = null;
let inFlightFilterKey: string | null = null;

export const useMyListStore = create<MyListStore>()(
  persist(
    (set, get) => ({
      items: {},
      episodeProgress: {},
      isLoading: false,
      listRevision: 0,

      hydrateItems: (incomingItems: SavedItem[]) => {
        if (!Array.isArray(incomingItems) || incomingItems.length === 0) return;
        const nextCorrections: Record<number, { season: number; episode: number }> = {};
        const patch: Record<string | number, SavedItem> = {};
        for (const rawItem of incomingItems) {
          if (!rawItem || !rawItem.tmdb_id) continue;
          const reconciled = reconcileTvItemDate(rawItem);
          patch[reconciled.tmdb_id] = reconciled;
          if (reconciled.is_up_to_date === true) {
            addUpToDateShowToCache(reconciled.tmdb_id);
          } else if (reconciled.is_up_to_date === false) {
            removeUpToDateShowFromCache(reconciled.tmdb_id);
          }
          if (reconciled.next_episode?.season_number && reconciled.next_episode?.episode_number) {
            nextCorrections[reconciled.tmdb_id] = {
              season: reconciled.next_episode.season_number,
              episode: reconciled.next_episode.episode_number,
            };
          }
        }
        if (Object.keys(nextCorrections).length > 0) {
          saveCorrectedEpisodesToCache(nextCorrections);
        }
        set((state) => ({
          items: { ...state.items, ...patch },
        }));
      },
      
      fetchMyList: async (statusFilter?: string) => {
        const filterKey = statusFilter || '';
        if (inFlightFetchMyList && inFlightFilterKey === filterKey) {
          return inFlightFetchMyList;
        }

        inFlightFilterKey = filterKey;
        let currentFetch: Promise<void> | null = null;
        currentFetch = (async () => {
          // Apenas ativa isLoading se ainda não tiver itens carregados (padrão SWR)
          if (Object.keys(get().items).length === 0) {
            set({ isLoading: true });
          }
          try {
            const endpoint = statusFilter ? `/api/my-list?status=${encodeURIComponent(statusFilter)}` : '/api/my-list';
            const res = await api.get(endpoint);
            const rawList = Array.isArray(res?.data)
              ? res.data
              : (Array.isArray(res)
                ? res
                : (Array.isArray(res?.data?.items)
                  ? res.data.items
                  : (Array.isArray(res?.data?.data)
                    ? res.data.data
                    : null)));

            if (!rawList) {
              console.warn('[useMyListStore] Formato inesperado na resposta de /api/my-list:', res?.data);
              return;
            }

            const itemsMap: Record<string | number, SavedItem> = {};
            const newCorrections: Record<number, { season: number; episode: number }> = {};
            
            rawList.forEach((item: any) => {
              const rawTmdbId = item.media?.tmdb_id ?? item.tmdb_id;
              const parsedTmdbId = typeof rawTmdbId === 'string' ? parseInt(rawTmdbId, 10) : Number(rawTmdbId);
              const tmdbId = (!isNaN(parsedTmdbId) && parsedTmdbId > 0) ? parsedTmdbId : (typeof item.id === 'number' ? item.id : undefined);
              if (tmdbId) {
                const mediaType = item.media?.media_type || item.media_type || 'movie';
                const rawSavedItem: SavedItem = {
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
                const savedItem = reconcileTvItemDate(rawSavedItem);
                itemsMap[tmdbId] = savedItem;

                // Sincroniza o cache local com a resposta oficial (reconciliada com a data civil local)
                if (savedItem.is_up_to_date === true) {
                  addUpToDateShowToCache(tmdbId);
                } else if (savedItem.is_up_to_date === false) {
                  removeUpToDateShowFromCache(tmdbId);
                }

                if (item.next_episode?.season_number && item.next_episode?.episode_number) {
                  newCorrections[tmdbId] = {
                    season: item.next_episode.season_number,
                    episode: item.next_episode.episode_number,
                  };
                }
              }
            });

            if (Object.keys(newCorrections).length > 0) {
              saveCorrectedEpisodesToCache(newCorrections);
            }

            set((state) => {
              if (!statusFilter) {
                return { items: itemsMap };
              }
              const cleanPrev = sanitizeItemsMap(state.items);
              const requestedStatuses = new Set(
                statusFilter
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              );
              const nextItems: Record<string | number, SavedItem> = {};
              for (const [key, existing] of Object.entries(cleanPrev)) {
                // Preserva apenas itens cujo status NÃO foi solicitado neste filtro (ex.: completed, dropped)
                // ou itens otimistas em criação (temp-), removendo itens fantasmas do cache local
                if (
                  existing?.id?.startsWith('temp-') ||
                  !requestedStatuses.has(existing.status)
                ) {
                  nextItems[key] = existing;
                }
              }
              return {
                items: { ...nextItems, ...itemsMap },
              };
            });
          } catch (error) {
            console.error('Failed to fetch my list', error);
          } finally {
            set({ isLoading: false });
            if (inFlightFetchMyList === currentFetch) {
              inFlightFetchMyList = null;
              inFlightFilterKey = null;
            }
          }
        })();

        inFlightFetchMyList = currentFetch;
        return currentFetch;
      },

  fetchProgress: async (tmdb_id) => {
    const item = get().items[tmdb_id];
    if (!item || item.id.startsWith('temp-')) return;
    try {
      const data = await resilientFetch<EpisodeProgress[]>(`/api/my-list/${item.id}/progress`);
      set((state) => ({
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: Array.isArray(data) ? data : []
        }
      }));
    } catch (error) {
      console.error('Failed to fetch progress', error);
    }
  },

  toggleEpisode: async (tmdb_id, season, episode, isWatched) => {
    let item = get().items[tmdb_id];
    if (!item) {
      if (!isWatched) return; // Can't unmark an episode if series isn't in list
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return; // Failed to add to list or stuck
      
      // Backend will automatically switch to watching, let's mirror it optimistically
      set((state) => ({
        items: {
          ...state.items,
          [tmdb_id]: { ...state.items[tmdb_id], status: 'watching' }
        }
      }));
    } else {
      if (item.id.startsWith('temp-')) {
        let retries = 0;
        while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
          await new Promise(r => setTimeout(r, 100));
          retries++;
        }
        item = get().items[tmdb_id];
        if (!item || item.id.startsWith('temp-')) return;
      }
      
      if (item.status === 'plan_to_watch' && isWatched) {
        set((state) => ({
          items: {
            ...state.items,
            [tmdb_id]: { ...item, status: 'watching' }
          }
        }));
      }
    }

    // Optimistic update
    const prevProgress = get().episodeProgress[tmdb_id] || [];
    const prevItem = get().items[tmdb_id];

    let optimisticNextEpisode: NextEpisodeData | null = prevItem?.next_episode ? { ...prevItem.next_episode } : null;
    let optimisticIsUpToDate: boolean | null = prevItem?.is_up_to_date ?? false;
    let needsAsyncSeasonResolve = false;

    if (isWatched) {
      const curS = prevItem?.next_episode?.season_number ?? season;
      const curE = prevItem?.next_episode?.episode_number ?? episode;
      if (season > curS || (season === curS && episode >= curE)) {
        const syncResolved = resolveAfterWatchingEpisodeSync(tmdb_id, season, episode);
        if (syncResolved !== undefined) {
          optimisticIsUpToDate = syncResolved.isUpToDate;
          optimisticNextEpisode = syncResolved.nextEpisode;
          if (syncResolved.isUpToDate) {
            addUpToDateShowToCache(tmdb_id);
            if (syncResolved.nextEpisode) {
              saveCorrectedEpisodesToCache({
                [tmdb_id]: {
                  season: syncResolved.nextEpisode.season_number,
                  episode: syncResolved.nextEpisode.episode_number,
                },
              });
            } else {
              removeCorrectedEpisodeFromCache(tmdb_id);
            }
          } else if (syncResolved.nextEpisode) {
            removeUpToDateShowFromCache(tmdb_id);
            saveCorrectedEpisodesToCache({
              [tmdb_id]: {
                season: syncResolved.nextEpisode.season_number,
                episode: syncResolved.nextEpisode.episode_number,
              },
            });
          }
        } else {
          // Temporada ainda não estava em memória: resolvemos em paralelo (~80ms) sem gravar episódio falso em cache
          needsAsyncSeasonResolve = true;
          optimisticNextEpisode = {
            season_number: season,
            episode_number: episode + 1,
            name: `Episódio ${episode + 1}`,
            is_released: true,
          };
        }
      }
    } else {
      removeUpToDateShowFromCache(tmdb_id);
      optimisticIsUpToDate = false;
      const curS = prevItem?.next_episode?.season_number;
      const curE = prevItem?.next_episode?.episode_number;
      if (!curS || season < curS || (season === curS && curE !== undefined && episode <= curE)) {
        const cachedSeason = getCachedSeasonEpisodes(tmdb_id, season);
        const realEpMeta = cachedSeason?.find((e) => e.episode_number === episode);
        optimisticNextEpisode = {
          season_number: season,
          episode_number: episode,
          name: realEpMeta?.name || `Episódio ${episode}`,
          air_date: realEpMeta?.air_date ?? null,
          is_released: true,
        };
        saveCorrectedEpisodesToCache({ [tmdb_id]: { season, episode } });
      }
    }

    const optimisticItem: SavedItem | undefined = prevItem ? {
      ...prevItem,
      status: (prevItem.status === 'plan_to_watch' && isWatched) ? 'watching' : prevItem.status,
      rewatch_count: isWatched ? prevItem.rewatch_count : 0,
      last_watched_at: new Date().toISOString(),
      is_up_to_date: optimisticIsUpToDate,
      next_episode: optimisticNextEpisode
    } : undefined;

    set((state) => ({
      items: optimisticItem ? { ...state.items, [tmdb_id]: optimisticItem } : state.items,
      episodeProgress: {
        ...state.episodeProgress,
        [tmdb_id]: isWatched 
          ? [...prevProgress.filter(p => !(p.season_number === season && p.episode_number === episode)), { season_number: season, episode_number: episode, rewatch_count: 0 }]
          : prevProgress.filter(p => !(p.season_number === season && p.episode_number === episode))
      }
    }));

    // Se a temporada ainda não estava em memória, resolve imediatamente em paralelo (troca de temporada ou série em dia)
    const asyncResolvePromise = needsAsyncSeasonResolve
      ? resolveAfterWatchingEpisodeAsync(tmdb_id, season, episode).then((resolved) => {
          if (!resolved) return;
          if (resolved.isUpToDate) {
            addUpToDateShowToCache(tmdb_id);
            if (resolved.nextEpisode) {
              saveCorrectedEpisodesToCache({
                [tmdb_id]: {
                  season: resolved.nextEpisode.season_number,
                  episode: resolved.nextEpisode.episode_number,
                },
              });
            } else {
              removeCorrectedEpisodeFromCache(tmdb_id);
            }
          } else if (resolved.nextEpisode) {
            removeUpToDateShowFromCache(tmdb_id);
            saveCorrectedEpisodesToCache({
              [tmdb_id]: {
                season: resolved.nextEpisode.season_number,
                episode: resolved.nextEpisode.episode_number,
              },
            });
          }
          set((state) => {
            const current = state.items[tmdb_id];
            if (!current) return state;
            return {
              items: {
                ...state.items,
                [tmdb_id]: {
                  ...current,
                  is_up_to_date: resolved.isUpToDate,
                  next_episode: resolved.nextEpisode,
                },
              },
            };
          });
        })
      : Promise.resolve();

    try {
      await Promise.all([
        isWatched
          ? resilientFetch(`/api/my-list/${item.id}/progress`, {
              method: 'POST',
              body: { season_number: season, episode_number: episode }
            })
          : resilientFetch(`/api/my-list/${item.id}/progress/${season}/${episode}`, {
              method: 'DELETE'
            }),
        asyncResolvePromise,
      ]);
      get().fetchMyList('watching,plan_to_watch,upcoming');
      if (get().episodeProgress[tmdb_id]) {
        get().fetchProgress(tmdb_id);
      }
    } catch (error) {
      console.error('Failed to toggle episode', error);
      // Revert optimistic update
      set((state) => ({
        items: prevItem ? { ...state.items, [tmdb_id]: prevItem } : state.items,
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
      toast.add({
        title: "Erro ao atualizar episódio",
        description: "Não foi possível salvar o progresso. Tente novamente.",
        type: "error"
      });
    }
  },

  addToList: async (tmdb_id, media_type, extra) => {
    const numericTmdbId = Number(tmdb_id);
    if (!numericTmdbId || isNaN(numericTmdbId)) {
      console.warn('Cannot add to list: invalid tmdb_id', tmdb_id);
      return;
    }

    const effectiveReleaseDate = extra?.release_date;
    const isReleased = Boolean(
      effectiveReleaseDate && 
      typeof effectiveReleaseDate === 'string' && 
      effectiveReleaseDate.trim() !== '' && 
      new Date(effectiveReleaseDate.trim()) <= new Date()
    );
    let targetStatus: ListStatus = extra?.status || (isReleased ? 'plan_to_watch' : 'upcoming');
    if (!isReleased && (targetStatus === 'completed' || targetStatus === 'watching')) {
      targetStatus = 'upcoming';
    }

    const tempId = `temp-${Date.now()}`;
    const exploreBefore = useExploreStore.getState();
    const wasInRecommendations = exploreBefore.hasRecommendationItem(numericTmdbId, media_type);

    // Se a obra estava nas recomendações do Explorar, inicia transição suave de saída e ejeção imediata
    if (wasInRecommendations) {
      exploreBefore.animateAndEjectItem(numericTmdbId, media_type);
    }

    // Optimistic update
    set((state) => ({
      items: {
        ...state.items,
        [numericTmdbId]: {
          id: tempId,
          tmdb_id: numericTmdbId,
          status: targetStatus,
          media_type,
          title: extra?.title || undefined,
          poster_path: extra?.poster_path || undefined,
          backdrop_path: extra?.backdrop_path || undefined,
          release_date: extra?.release_date || null,
        }
      }
    }));

    try {
      const data = await resilientFetch<any>('/api/my-list', {
        method: 'POST',
        body: {
          tmdb_id: numericTmdbId,
          media_type,
          status: targetStatus,
          title: extra?.title || undefined,
          poster_path: extra?.poster_path || undefined,
          backdrop_path: extra?.backdrop_path || undefined,
          release_date: extra?.release_date || undefined,
        },
      });
      // Update with the real internal ID and media from DB
      set((state) => ({
        listRevision: state.listRevision + 1,
        items: {
          ...state.items,
          [numericTmdbId]: {
            ...state.items[numericTmdbId],
            id: data.id,
            tmdb_id: data.media?.tmdb_id || numericTmdbId,
            status: data.status || targetStatus,
            media_type: data.media?.media_type || state.items[numericTmdbId]?.media_type || media_type,
            title: data.media?.title || state.items[numericTmdbId]?.title || extra?.title || undefined,
            poster_path: data.media?.poster_path || state.items[numericTmdbId]?.poster_path || extra?.poster_path || undefined,
            backdrop_path: data.media?.backdrop_path || state.items[numericTmdbId]?.backdrop_path || extra?.backdrop_path || undefined,
            release_date: data.media?.release_date ?? extra?.release_date ?? null,
          }
        }
      }));

      // Invalida o throttle local e repõe silenciosamente caso alguma seção do Explorar se aproxime do mínimo
      const exploreAfter = useExploreStore.getState();
      exploreAfter.invalidateFeedCache();
      if (wasInRecommendations) {
        exploreAfter.replenishIfNeeded();
      }

      if (data.status === 'upcoming') {
        if (extra?.status !== 'upcoming') {
          toast.add({
            title: "Adicionado a 'Aguardando Estreia'",
            description: "Avisaremos você assim que o título for lançado!",
            type: "success"
          });
        }
      } else if (
        wasInRecommendations &&
        typeof window !== 'undefined' &&
        window.location.pathname.startsWith('/explore')
      ) {
        const resolvedTitle = data.media?.title || extra?.title;
        toast.add({
          title: "Adicionado à sua biblioteca",
          description: resolvedTitle
            ? `"${resolvedTitle}" foi salvo na sua lista e substituído por outra recomendação.`
            : "Obra salva na sua lista e substituída nas recomendações.",
          type: "success"
        });
      }
    } catch (error) {
      console.error('Failed to add to list', error);
      // Revert optimistic update e restaura recomendações caso tenha sido ejetado
      set((state) => {
        const newItems = { ...state.items };
        delete newItems[numericTmdbId];
        return { items: newItems };
      });
      if (wasInRecommendations) {
        const exploreRevert = useExploreStore.getState();
        exploreRevert.unmarkEjectedItem(numericTmdbId, media_type);
        exploreRevert.fetchFeed(true, { preserveOrder: true });
      }
    }
  },

  updateStatus: async (tmdb_id, newStatus) => {
    let item = get().items[tmdb_id];
    if (!item) return;

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const oldStatus = item.status;
    const oldRating = item.rating;
    const oldFavorite = item.is_favorite;
    const oldRewatch = item.rewatch_count ?? 0;
    
    // Optimistic update
    const shouldClearRating = ['plan_to_watch', 'upcoming'].includes(newStatus);
    const shouldClearFavorite = !['watching', 'completed'].includes(newStatus);
    set((state) => {
      const currentItem = state.items[tmdb_id] || item;
      return {
        items: {
          ...state.items,
          [tmdb_id]: { 
            ...currentItem, 
            status: newStatus,
            rating: shouldClearRating ? undefined : currentItem.rating,
            rewatch_count: shouldClearRating ? 0 : currentItem.rewatch_count,
            is_favorite: shouldClearFavorite ? false : currentItem.is_favorite,
          }
        }
      };
    });

    try {
      const data = await resilientFetch<any>(`/api/my-list/${item.id}`, {
        method: 'PATCH',
        body: { status: newStatus },
      });
      const finalStatus = data?.status || newStatus;
      const finalShouldClearRating = ['plan_to_watch', 'upcoming'].includes(finalStatus);
      const finalShouldClearFavorite = !['watching', 'completed'].includes(finalStatus);
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          listRevision: state.listRevision + 1,
          items: {
            ...state.items,
            [tmdb_id]: { 
              ...currentItem, 
              status: finalStatus,
              // Preserva a nota atual de currentItem caso o usuário tenha acabado de avaliar!
              rating: finalShouldClearRating ? undefined : (currentItem.rating ?? (data?.rating != null ? data.rating : undefined)),
              rewatch_count: finalShouldClearRating ? 0 : (data?.rewatch_count !== undefined ? data.rewatch_count : currentItem.rewatch_count),
              is_favorite: finalShouldClearFavorite ? false : (data?.is_favorite !== undefined ? Boolean(data.is_favorite) : currentItem.is_favorite),
            }
          }
        };
      });
      if (item.media_type === 'tv' && (newStatus === 'completed' || finalStatus === 'watching')) {
        get().fetchProgress(tmdb_id);
      }
    } catch (error: any) {
      console.error('Failed to update status', error);
      // Revert
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          items: {
            ...state.items,
            [tmdb_id]: { ...currentItem, status: oldStatus, rating: oldRating, rewatch_count: oldRewatch, is_favorite: oldFavorite }
          }
        };
      });
      const errorDetail = error?.response?.data?.detail;
      if (errorDetail) {
        toast.add({
          title: "Ação não permitida",
          description: errorDetail,
          type: "error"
        });
      }
    }
  },

  updateRating: async (tmdb_id, rating) => {
    let item = get().items[tmdb_id];
    if (!item) return;

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const oldRating = item.rating;
    const oldStatus = item.status;
    const targetStatus = (item.status === 'plan_to_watch' || item.status === 'upcoming') ? 'watching' : item.status;

    set((state) => {
      const currentItem = state.items[tmdb_id] || item;
      return {
        items: {
          ...state.items,
          [tmdb_id]: { ...currentItem, rating, status: targetStatus }
        }
      };
    });

    try {
      const data = await resilientFetch<any>(`/api/my-list/${item.id}`, {
        method: 'PATCH',
        body: { rating, status: targetStatus },
      });
      if (data) {
        set((state) => {
          const currentItem = state.items[tmdb_id] || item;
          return {
            listRevision: state.listRevision + 1,
            items: {
              ...state.items,
              [tmdb_id]: {
                ...currentItem,
                rating: data.rating ?? rating,
                status: data.status || targetStatus,
              }
            }
          };
        });
      }
    } catch (error) {
      console.error('Failed to update rating', error);
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          items: {
            ...state.items,
            [tmdb_id]: { ...currentItem, rating: oldRating, status: oldStatus }
          }
        };
      });
      toast.add({
        title: "Erro ao registrar nota",
        description: "Não foi possível salvar a nota. Tente novamente.",
        type: "error"
      });
    }
  },

  updateRewatchCount: async (tmdb_id, rewatchCount) => {
    let item = get().items[tmdb_id];
    if (!item) return;

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const clampedCount = Math.max(0, rewatchCount);
    const oldRewatch = item.rewatch_count ?? 0;
    const oldStatus = item.status;
    const prevProgress = get().episodeProgress[tmdb_id] || [];

    const targetStatus: ListStatus = (clampedCount > 0 && item.media_type === 'movie' && item.status !== 'completed')
      ? 'completed'
      : item.status;

    set((state) => {
      const currentItem = state.items[tmdb_id] || item;
      const nextEpProgress = item.media_type === 'tv' && state.episodeProgress[tmdb_id]
        ? state.episodeProgress[tmdb_id].map(p => ({
            ...p,
            rewatch_count: clampedCount === 0
              ? 0
              : (clampedCount > oldRewatch
                  ? Math.max(p.rewatch_count ?? 0, clampedCount)
                  : Math.min(p.rewatch_count ?? 0, clampedCount))
          }))
        : state.episodeProgress[tmdb_id];

      return {
        items: {
          ...state.items,
          [tmdb_id]: {
            ...currentItem,
            rewatch_count: clampedCount,
            status: targetStatus,
            last_watched_at: clampedCount > oldRewatch ? new Date().toISOString() : currentItem.last_watched_at,
          }
        },
        episodeProgress: nextEpProgress
          ? { ...state.episodeProgress, [tmdb_id]: nextEpProgress }
          : state.episodeProgress
      };
    });

    try {
      const data = await resilientFetch<any>(`/api/my-list/${item.id}`, {
        method: 'PATCH',
        body: { rewatch_count: clampedCount },
      });
      if (data) {
        set((state) => {
          const currentItem = state.items[tmdb_id] || item;
          return {
            items: {
              ...state.items,
              [tmdb_id]: {
                ...currentItem,
                rewatch_count: data.rewatch_count ?? clampedCount,
                status: data.status || currentItem.status,
              }
            }
          };
        });
      }
      if (item.media_type === 'tv') {
        await get().fetchProgress(tmdb_id);
        get().fetchMyList();
      }
    } catch (error: any) {
      console.error('Failed to update rewatch count', error);
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          items: {
            ...state.items,
            [tmdb_id]: { ...currentItem, rewatch_count: oldRewatch, status: oldStatus }
          },
          episodeProgress: {
            ...state.episodeProgress,
            [tmdb_id]: prevProgress
          }
        };
      });
      const errorDetail = error?.response?.data?.detail;
      toast.add({
        title: "Erro ao atualizar reassistido",
        description: errorDetail || "Não foi possível salvar. Tente novamente.",
        type: "error"
      });
    }
  },

  updateEpisodeRating: async (tmdb_id, season, episode, rating) => {
    let item = get().items[tmdb_id];
    if (!item) {
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    } else if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const prevProgress = get().episodeProgress[tmdb_id] || [];
    const exists = prevProgress.find(p => p.season_number === season && p.episode_number === episode);

    // Optimistic update
    set((state) => ({
      episodeProgress: {
        ...state.episodeProgress,
        [tmdb_id]: exists
          ? prevProgress.map(p => (p.season_number === season && p.episode_number === episode ? { ...p, rating } : p))
          : [...prevProgress, { season_number: season, episode_number: episode, rating }]
      }
    }));

    try {
      await api.patch(`/api/my-list/${item.id}/progress/${season}/${episode}/rating`, { rating });
    } catch (error) {
      console.error('Failed to update episode rating', error);
      // rollback
      set((state) => ({
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
    }
  },

  updateEpisodeRewatch: async (tmdb_id, season, episode, rewatchCount) => {
    let item = get().items[tmdb_id];
    if (!item) {
      if (rewatchCount <= 0) return;
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    } else if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const clampedCount = Math.max(0, rewatchCount);
    const prevProgress = get().episodeProgress[tmdb_id] || [];
    const prevSeriesRewatch = get().items[tmdb_id]?.rewatch_count ?? 0;
    const exists = prevProgress.find(p => p.season_number === season && p.episode_number === episode);

    // Optimistic update
    set((state) => ({
      episodeProgress: {
        ...state.episodeProgress,
        [tmdb_id]: exists
          ? prevProgress.map(p => (p.season_number === season && p.episode_number === episode ? { ...p, rewatch_count: clampedCount } : p))
          : [...prevProgress, { season_number: season, episode_number: episode, rewatch_count: clampedCount }]
      }
    }));

    try {
      await resilientFetch(`/api/my-list/${item.id}/progress/${season}/${episode}/rewatch`, {
        method: 'PATCH',
        body: { rewatch_count: clampedCount }
      });
      await get().fetchMyList();
      const newSeriesRewatch = get().items[tmdb_id]?.rewatch_count ?? 0;
      if (newSeriesRewatch > prevSeriesRewatch) {
        toast.add({
          title: "Série marcada como Reassistida! 🔄",
          description: `Todos os episódios foram reassistidos (${newSeriesRewatch}x).`,
          type: "success"
        });
      }
    } catch (error: any) {
      console.error('Failed to update episode rewatch', error);
      set((state) => ({
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
      const errorDetail = error?.response?.data?.detail;
      toast.add({
        title: "Erro ao atualizar episódio",
        description: errorDetail || "Não foi possível salvar a revisão do episódio.",
        type: "error"
      });
    }
  },

  updateSeasonRewatch: async (tmdb_id, season, rewatchCount) => {
    let item = get().items[tmdb_id];
    if (!item) {
      if (rewatchCount <= 0) return;
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    } else if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const clampedCount = Math.max(0, rewatchCount);
    const prevProgress = get().episodeProgress[tmdb_id] || [];
    const prevSeriesRewatch = get().items[tmdb_id]?.rewatch_count ?? 0;

    set((state) => ({
      episodeProgress: {
        ...state.episodeProgress,
        [tmdb_id]: prevProgress.map(p =>
          p.season_number === season ? { ...p, rewatch_count: clampedCount } : p
        )
      }
    }));

    try {
      await resilientFetch(`/api/my-list/${item.id}/progress/season/${season}/rewatch`, {
        method: 'POST',
        body: { rewatch_count: clampedCount }
      });
      await get().fetchProgress(tmdb_id);
      await get().fetchMyList();
      const newSeriesRewatch = get().items[tmdb_id]?.rewatch_count ?? 0;
      if (newSeriesRewatch > prevSeriesRewatch) {
        toast.add({
          title: "Série marcada como Reassistida! 🔄",
          description: `Todos os episódios foram reassistidos (${newSeriesRewatch}x).`,
          type: "success"
        });
      }
    } catch (error: any) {
      console.error('Failed to update season rewatch', error);
      set((state) => ({
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
      const errorDetail = error?.response?.data?.detail;
      toast.add({
        title: "Erro ao atualizar temporada",
        description: errorDetail || "Não foi possível atualizar a revisão da temporada.",
        type: "error"
      });
    }
  },

  toggleFavorite: async (tmdb_id) => {
    let item = get().items[tmdb_id];
    if (!item) return;

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    if (!['watching', 'completed'].includes(item.status)) {
      toast.add({
        title: "Ação não permitida",
        description: "Apenas mídias com status 'Assistindo' ou 'Concluído' podem ser favoritadas.",
        type: "warning"
      });
      return;
    }

    const oldFavorite = !!item.is_favorite;
    const newFavorite = !oldFavorite;

    // Optimistic update
    set((state) => {
      const currentItem = state.items[tmdb_id] || item;
      return {
        items: {
          ...state.items,
          [tmdb_id]: {
            ...currentItem,
            is_favorite: newFavorite,
          }
        }
      };
    });

    try {
      const data = await resilientFetch<any>(`/api/my-list/${item.id}`, {
        method: 'PATCH',
        body: { is_favorite: newFavorite },
      });
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          listRevision: state.listRevision + 1,
          items: {
            ...state.items,
            [tmdb_id]: {
              ...currentItem,
              is_favorite: data?.is_favorite !== undefined ? Boolean(data.is_favorite) : newFavorite,
            }
          }
        };
      });
      toast.add({
        title: newFavorite ? "Adicionado aos Favoritos! ❤️" : "Removido dos Favoritos",
        description: newFavorite 
          ? "Esta obra terá peso maior nas suas recomendações no Explorar." 
          : "O título foi desmarcado como favorito.",
        type: "success"
      });
    } catch (error: any) {
      console.error('Failed to toggle favorite', error);
      // Revert optimistic update
      set((state) => {
        const currentItem = state.items[tmdb_id] || item;
        return {
          items: {
            ...state.items,
            [tmdb_id]: {
              ...currentItem,
              is_favorite: oldFavorite,
            }
          }
        };
      });
      const errorDetail = error?.response?.data?.detail;
      toast.add({
        title: "Erro ao atualizar favorito",
        description: errorDetail || "Não foi possível atualizar o favorito.",
        type: "error"
      });
    }
  },

  removeFromList: async (tmdb_id) => {
    let item = get().items[tmdb_id];
    if (!item) return;

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) {
         // if it's still stuck or removed, just optimistically delete and return
         set((state) => {
           const newItems = { ...state.items };
           delete newItems[tmdb_id];
           return { items: newItems };
         });
         return;
      }
    }

    // Optimistic update
    removeUpToDateShowFromCache(tmdb_id);
    set((state) => {
      const newItems = { ...state.items };
      delete newItems[tmdb_id];
      return { items: newItems };
    });

    try {
      await resilientFetch(`/api/my-list/${item.id}`, {
        method: 'DELETE',
      });
      set((state) => ({ listRevision: state.listRevision + 1 }));
    } catch (error) {
      console.error('Failed to remove from list', error);
      // Revert
      set((state) => ({
        items: {
          ...state.items,
          [tmdb_id]: item
        }
      }));
    }
  },

  bulkMarkEpisodes: async (tmdb_id, season, episode) => {
    let item = get().items[tmdb_id];
    if (!item) {
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const prevItem = get().items[tmdb_id];
    const prevProgress = get().episodeProgress[tmdb_id] || [];
    const existingSet = new Set(prevProgress.map(p => `${p.season_number}:${p.episode_number}`));
    const optimisticProgress = [...prevProgress];
    for (let e = 1; e <= episode; e++) {
      if (!existingSet.has(`${season}:${e}`)) {
        optimisticProgress.push({ season_number: season, episode_number: e });
      }
    }

    if (prevItem) {
      set((state) => ({
        items: {
          ...state.items,
          [tmdb_id]: {
            ...prevItem,
            status: 'watching',
            last_watched_at: new Date().toISOString(),
            is_up_to_date: false,
            next_episode: {
              season_number: season,
              episode_number: episode + 1,
              name: `Episódio ${episode + 1}`,
              is_released: true
            }
          }
        },
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: optimisticProgress
        }
      }));
      saveCorrectedEpisodesToCache({ [tmdb_id]: { season, episode: episode + 1 } });
    }

    try {
      await resilientFetch(`/api/my-list/${item.id}/progress/bulk`, {
        method: 'POST',
        body: { season_number: season, episode_number: episode }
      });
      // Sync progress in background
      await get().fetchProgress(tmdb_id);
      get().fetchMyList();
    } catch (error) {
      console.error('Failed to bulk mark episodes', error);
      set((state) => ({
        items: prevItem ? { ...state.items, [tmdb_id]: prevItem } : state.items,
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
      toast.add({
        title: "Erro ao marcar episódios",
        description: "Não foi possível marcar em lote. Tente novamente.",
        type: "error"
      });
    }
  },

  toggleSeason: async (tmdb_id, season, episodeCount, isWatched) => {
    let item = get().items[tmdb_id];
    if (!item) {
      if (!isWatched) return;
      await get().addToList(tmdb_id, 'tv');
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;

      set((state) => ({
        items: {
          ...state.items,
          [tmdb_id]: { ...state.items[tmdb_id], status: 'watching' }
        }
      }));
    } else if (item.id.startsWith('temp-')) {
      let retries = 0;
      while (get().items[tmdb_id]?.id?.startsWith('temp-') && retries < 50) {
        await new Promise(r => setTimeout(r, 100));
        retries++;
      }
      item = get().items[tmdb_id];
      if (!item || item.id.startsWith('temp-')) return;
    }

    const prevItem = get().items[tmdb_id];
    const prevProgress = get().episodeProgress[tmdb_id] || [];

    // Optimistic progress update
    let nextProgress: EpisodeProgress[];
    if (isWatched) {
      const existingMap = new Map(
        prevProgress
          .filter(p => p.season_number === season)
          .map(p => [p.episode_number, p])
      );
      const otherSeasons = prevProgress.filter(p => p.season_number !== season);
      const seasonEpisodes: EpisodeProgress[] = [];
      for (let e = 1; e <= episodeCount; e++) {
        seasonEpisodes.push(existingMap.get(e) || { season_number: season, episode_number: e, rewatch_count: 0 });
      }
      nextProgress = [...otherSeasons, ...seasonEpisodes];
    } else {
      nextProgress = prevProgress.filter(p => p.season_number !== season);
      removeUpToDateShowFromCache(tmdb_id);
    }

    const optimisticItem: SavedItem | undefined = prevItem ? {
      ...prevItem,
      status: isWatched
        ? (prevItem.status === 'plan_to_watch' ? 'watching' : prevItem.status)
        : (prevItem.status === 'completed' ? 'watching' : prevItem.status),
      rewatch_count: isWatched ? prevItem.rewatch_count : 0,
      last_watched_at: isWatched ? new Date().toISOString() : prevItem.last_watched_at,
      is_up_to_date: isWatched ? prevItem.is_up_to_date : false,
      next_episode: isWatched
        ? {
            season_number: season + 1,
            episode_number: 1,
            name: 'Episódio 1',
            is_released: true
          }
        : {
            season_number: season,
            episode_number: 1,
            name: 'Episódio 1',
            is_released: true
          }
    } : undefined;

    set((state) => ({
      items: optimisticItem ? { ...state.items, [tmdb_id]: optimisticItem } : state.items,
      episodeProgress: {
        ...state.episodeProgress,
        [tmdb_id]: nextProgress
      }
    }));

    try {
      if (isWatched) {
        await resilientFetch(`/api/my-list/${item.id}/progress/season/${season}`, {
          method: 'POST'
        });
      } else {
        await resilientFetch(`/api/my-list/${item.id}/progress/season/${season}`, {
          method: 'DELETE'
        });
      }
      await get().fetchProgress(tmdb_id);
      get().fetchMyList();
    } catch (error: any) {
      console.error('Failed to toggle season', error);
      set((state) => ({
        items: prevItem ? { ...state.items, [tmdb_id]: prevItem } : state.items,
        episodeProgress: {
          ...state.episodeProgress,
          [tmdb_id]: prevProgress
        }
      }));
      const errorDetail = error?.response?.data?.detail;
      toast.add({
        title: "Erro ao atualizar temporada",
        description: errorDetail || "Não foi possível salvar o progresso da temporada. Tente novamente.",
        type: "error"
      });
    }
  }
}),
{
  name: 'omniwatch_my_list',
  version: 2,
  migrate: (persistedState: any) => {
    if (persistedState && typeof persistedState === 'object' && persistedState.items) {
      return {
        ...persistedState,
        items: sanitizeItemsMap(persistedState.items),
      };
    }
    return persistedState;
  },
  merge: (persistedState: any, currentState) => {
    const persistedObj =
      persistedState && typeof persistedState === 'object' ? persistedState : {};
    return {
      ...currentState,
      ...persistedObj,
      items: sanitizeItemsMap(persistedObj.items ?? currentState.items),
    };
  },
  partialize: (state) => ({ items: sanitizeItemsMap(state.items) }),
}
)
);
