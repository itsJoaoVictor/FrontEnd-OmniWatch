import { create } from "zustand";
import { api } from "@/lib/axios";
import {
  RecommendationItem,
  UpcomingRecommendations,
  PersonaCarousel,
} from "@/types/recommendation";

interface FeedResponse {
  explore: RecommendationItem[];
  recent_vibe?: RecommendationItem[];
  upcoming: UpcomingRecommendations;
  personas: PersonaCarousel[];
  is_stale?: boolean;
  last_generated_at?: string | null;
}

interface FetchFeedOptions {
  preserveOrder?: boolean;
}

interface EjectItemOptions {
  skipAutoReplenish?: boolean;
}

interface ExploreStoreState {
  // Dados cacheados
  exploreItems: RecommendationItem[];
  recentVibeItems: RecommendationItem[];
  upcomingData: UpcomingRecommendations;
  personasData: PersonaCarousel[];

  // Chaves em transição visual de saída (ex.: "movie:123", "tv:456", "any:123")
  removingKeys: Record<string, boolean>;

  // Estados de carregamento inicial (cold start)
  isLoadingExplore: boolean;
  isLoadingRecentVibe: boolean;
  isLoadingUpcoming: boolean;
  isLoadingPersonas: boolean;
  isRefreshingMovies: boolean;
  isRefreshingSeries: boolean;

  // Timestamps de última busca
  lastFetchedFeed: number | null;
  lastFetchedExplore: number | null;
  lastFetchedUpcoming: number | null;
  lastFetchedPersonas: number | null;

  // Ação unificada em lote (Single-Flight: 1 única requisição HTTP e 1 única consulta no DB)
  fetchFeed: (force?: boolean, options?: FetchFeedOptions) => Promise<void>;

  // Ações granulares (redirecionam para o feed em lote para evitar concorrência)
  fetchExplore: (force?: boolean) => Promise<void>;
  fetchUpcoming: (force?: boolean) => Promise<void>;
  fetchPersonas: (force?: boolean) => Promise<void>;

  // Renovação seletiva de pool ao concluir ciclo de lotes (O(M + K log K) no backend)
  refreshExploreBatch: (
    mediaType: "movie" | "tv",
    excludeIds: number[]
  ) => Promise<{ refreshed: boolean; count: number }>;

  // Verifica se a obra faz parte de qualquer recomendação ativa no Explorar
  hasRecommendationItem: (itemId: number, mediaType?: "movie" | "tv") => boolean;

  // Anima saída suave (300ms) e ejeta a obra das recomendações ao adicioná-la à biblioteca
  animateAndEjectItem: (itemId: number, mediaType?: "movie" | "tv") => void;

  // Ejeção imediata de uma obra recomendada (com reposição automática se aproximar/cair do mínimo)
  ejectItem: (
    itemId: number,
    mediaType?: "movie" | "tv",
    options?: EjectItemOptions
  ) => void;

  // Desfaz marcação temporária de ejeção caso a adição à lista falhe na rede
  unmarkEjectedItem: (itemId: number, mediaType?: "movie" | "tv") => void;

  // Verifica todas as seções e repõe silenciosamente preservando a ordem atual se necessário
  replenishIfNeeded: () => Promise<void>;

  // Ejeção/dispensa otimista instantânea (mantém compatibilidade com fluxos de dismiss)
  dismissItem: (itemId: number, mediaType?: "movie" | "tv") => void;

  // Invalida o throttle local para forçar revalidação na próxima visita ao Explorar
  invalidateFeedCache: () => void;

  // Reset do store
  clearStore: () => void;
}

const MIN_EXPLORE_PER_TYPE = 8;
const MIN_RECENT_VIBE = 8;
const MIN_PERSONA_ITEMS = 8;
const MIN_UPCOMING_PER_TYPE = 6;
const REPLENISH_BUFFER = 2;
const EJECT_SHIELD_TTL_MS = 60_000;

export function buildExploreMediaKey(
  itemId: number,
  mediaType?: "movie" | "tv" | string | null
): string {
  if (mediaType === "movie" || mediaType === "tv") {
    return `${mediaType}:${itemId}`;
  }
  return `any:${itemId}`;
}

export function isExploreItemRemoving(
  removingKeys: Record<string, boolean>,
  itemId: number,
  mediaType?: "movie" | "tv" | string | null
): boolean {
  if (!removingKeys) return false;
  if (mediaType === "movie" || mediaType === "tv") {
    if (removingKeys[`${mediaType}:${itemId}`]) return true;
  }
  return Boolean(
    removingKeys[`any:${itemId}`] ||
      (!mediaType && (removingKeys[`movie:${itemId}`] || removingKeys[`tv:${itemId}`]))
  );
}

// Conjunto temporário de obras recém-ejetadas (adicionadas/dispensadas) para blindar contra race conditions de respostas em voo
const recentlyEjectedMap = new Map<string, number>();
const ejectTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Memória de quais seções possuíam dados na sessão atual para acionar reposição certeira
let sectionPresence = {
  movies: false,
  series: false,
  vibe: false,
  upcomingMovies: false,
  upcomingSeries: false,
  personaIds: new Set<string>(),
};

function markRecentlyEjected(itemId: number, mediaType?: "movie" | "tv") {
  const now = Date.now();
  if (mediaType === "movie" || mediaType === "tv") {
    recentlyEjectedMap.set(`${mediaType}:${itemId}`, now);
  } else {
    recentlyEjectedMap.set(`movie:${itemId}`, now);
    recentlyEjectedMap.set(`tv:${itemId}`, now);
  }
}

function isRecentlyEjected(itemId: number, mediaType?: string | null): boolean {
  const now = Date.now();
  const checkKey = (key: string) => {
    const ts = recentlyEjectedMap.get(key);
    if (!ts) return false;
    if (now - ts > EJECT_SHIELD_TTL_MS) {
      recentlyEjectedMap.delete(key);
      return false;
    }
    return true;
  };
  if (mediaType === "movie" || mediaType === "tv") {
    return checkKey(`${mediaType}:${itemId}`);
  }
  return checkKey(`movie:${itemId}`) || checkKey(`tv:${itemId}`);
}

function matchesMediaTarget(
  item: RecommendationItem,
  targetId: number,
  targetType?: "movie" | "tv",
  fallbackType?: "movie" | "tv"
): boolean {
  if (Number(item.id) !== Number(targetId)) return false;
  if (!targetType) return true;
  const resolvedType = item.media_type || fallbackType;
  if (!resolvedType) return true;
  return resolvedType === targetType;
}

function mergePreservingOrder(
  currentList: RecommendationItem[],
  incomingList: RecommendationItem[],
  fallbackType?: "movie" | "tv"
): RecommendationItem[] {
  if (!currentList || currentList.length === 0) return incomingList;
  const incomingByKey = new Map<string, RecommendationItem>();
  for (const item of incomingList) {
    const mt = item.media_type || fallbackType || "movie";
    incomingByKey.set(`${mt}:${item.id}`, item);
  }

  const result: RecommendationItem[] = [];
  const usedKeys = new Set<string>();

  // Mantém os itens atualmente visíveis na exata ordem em que o usuário está vendo
  for (const existing of currentList) {
    const mt = existing.media_type || fallbackType || "movie";
    const key = `${mt}:${existing.id}`;
    if (isRecentlyEjected(existing.id, mt)) continue;
    const updated = incomingByKey.get(key);
    if (updated) {
      result.push(updated);
      usedKeys.add(key);
    } else {
      result.push(existing);
      usedKeys.add(key);
    }
  }

  // Anexa novas recomendações ao final para recompor o estoque acima do mínimo sem salto visual
  for (const incoming of incomingList) {
    const mt = incoming.media_type || fallbackType || "movie";
    const key = `${mt}:${incoming.id}`;
    if (!usedKeys.has(key) && !isRecentlyEjected(incoming.id, mt)) {
      result.push(incoming);
      usedKeys.add(key);
    }
  }

  return result;
}

// Promessa em voo para deduplicação absoluta no frontend (Single-Flight Pattern)
let inflightFeedPromise: Promise<void> | null = null;
let pendingForcedFollowUp: FetchFeedOptions | null = null;
const inflightRefreshPromises: Record<string, Promise<{ refreshed: boolean; count: number }> | null> = {};
let autoHealTimer: ReturnType<typeof setTimeout> | null = null;
let autoHealAttempts = 0;

export const useExploreStore = create<ExploreStoreState>((set, get) => ({
  exploreItems: [],
  recentVibeItems: [],
  upcomingData: { movies: [], series: [] },
  personasData: [],
  removingKeys: {},

  isLoadingExplore: true,
  isLoadingRecentVibe: true,
  isLoadingUpcoming: true,
  isLoadingPersonas: true,
  isRefreshingMovies: false,
  isRefreshingSeries: false,

  lastFetchedFeed: null,
  lastFetchedExplore: null,
  lastFetchedUpcoming: null,
  lastFetchedPersonas: null,

  fetchFeed: async (force = false, options?: FetchFeedOptions) => {
    // 1. Se já existe uma requisição em andamento:
    //    - Sem force: reutiliza a promessa atual.
    //    - Com force (ex.: reposição após POST /api/my-list): agenda revalidação imediata após o voo atual terminar.
    if (inflightFeedPromise) {
      if (force) {
        pendingForcedFollowUp = {
          preserveOrder: pendingForcedFollowUp?.preserveOrder ?? options?.preserveOrder,
        };
      }
      return inflightFeedPromise;
    }

    const state = get();
    const hasData =
      state.exploreItems.length > 0 ||
      state.recentVibeItems.length > 0 ||
      state.personasData.length > 0 ||
      state.upcomingData.movies.length > 0 ||
      state.upcomingData.series.length > 0;
    const now = Date.now();

    // 2. Throttle de 15 segundos se os dados já estiverem em memória
    if (!force && hasData && state.lastFetchedFeed && now - state.lastFetchedFeed < 15_000) {
      return;
    }

    // Se é cold start (primeira carga), sinaliza loading
    if (!hasData) {
      set({
        isLoadingExplore: true,
        isLoadingRecentVibe: true,
        isLoadingUpcoming: true,
        isLoadingPersonas: true,
      });
    }

    const preserveOrder = Boolean(options?.preserveOrder && hasData);

    inflightFeedPromise = (async () => {
      try {
        const res = await api.get<FeedResponse>("/api/recommendations/feed");
        if (res.data) {
          const rawExplore = (res.data.explore || []).filter(
            (i) => !isRecentlyEjected(i.id, i.media_type)
          );
          const rawVibe = (res.data.recent_vibe || []).filter(
            (i) => !isRecentlyEjected(i.id, i.media_type)
          );
          const up = res.data.upcoming || { movies: [], series: [] };
          const rawUpMovies = (up.movies || []).filter(
            (i) => !isRecentlyEjected(i.id, "movie")
          );
          const rawUpSeries = (up.series || up.tv || []).filter(
            (i) => !isRecentlyEjected(i.id, "tv")
          );
          const rawPersonas = (res.data.personas || []).map((p) => ({
            ...p,
            recommendations: (p.recommendations || []).filter(
              (i) => !isRecentlyEjected(i.id, i.media_type)
            ),
          }));

          const nowTs = Date.now();

          set((prev) => {
            let finalExplore = rawExplore;
            let finalVibe = rawVibe;
            let finalUpMovies = rawUpMovies;
            let finalUpSeries = rawUpSeries;
            let finalPersonas = rawPersonas;

            if (preserveOrder) {
              const prevMovies = prev.exploreItems.filter((i) => i.media_type === "movie");
              const prevSeries = prev.exploreItems.filter((i) => i.media_type === "tv");
              const nextMovies = rawExplore.filter((i) => i.media_type === "movie");
              const nextSeries = rawExplore.filter((i) => i.media_type === "tv");
              finalExplore = [
                ...mergePreservingOrder(prevMovies, nextMovies, "movie"),
                ...mergePreservingOrder(prevSeries, nextSeries, "tv"),
              ];
              finalVibe = mergePreservingOrder(prev.recentVibeItems, rawVibe);
              finalUpMovies = mergePreservingOrder(prev.upcomingData.movies, rawUpMovies, "movie");
              finalUpSeries = mergePreservingOrder(prev.upcomingData.series, rawUpSeries, "tv");

              const prevPersonaMap = new Map(prev.personasData.map((p) => [p.id, p]));
              finalPersonas = rawPersonas.map((np) => {
                const existingP = prevPersonaMap.get(np.id);
                if (!existingP) return np;
                return {
                  ...np,
                  recommendations: mergePreservingOrder(
                    existingP.recommendations || [],
                    np.recommendations || []
                  ),
                };
              });
            }

            // Atualiza presença conhecida das seções
            if (finalExplore.some((i) => i.media_type === "movie")) sectionPresence.movies = true;
            if (finalExplore.some((i) => i.media_type === "tv")) sectionPresence.series = true;
            if (finalVibe.length > 0) sectionPresence.vibe = true;
            if (finalUpMovies.length > 0) sectionPresence.upcomingMovies = true;
            if (finalUpSeries.length > 0) sectionPresence.upcomingSeries = true;
            for (const p of finalPersonas) {
              if (p.recommendations && p.recommendations.length > 0) {
                sectionPresence.personaIds.add(p.id);
              }
            }

            return {
              exploreItems: finalExplore,
              recentVibeItems: finalVibe,
              upcomingData: {
                movies: finalUpMovies,
                series: finalUpSeries,
              },
              personasData: finalPersonas,
              lastFetchedFeed: nowTs,
              lastFetchedExplore: nowTs,
              lastFetchedUpcoming: nowTs,
              lastFetchedPersonas: nowTs,
            };
          });

          // Se o backend sinalizou recálculo de cura em andamento (seção vazia ou abaixo do mínimo), reconsulta silenciosamente
          const afterState = get();
          const exploreMoviesCount = afterState.exploreItems.filter((i) => i.media_type === "movie").length;
          const exploreTvCount = afterState.exploreItems.filter((i) => i.media_type === "tv").length;
          const personaBelowMin = afterState.personasData.some(
            (p) =>
              sectionPresence.personaIds.has(p.id) &&
              (p.recommendations?.length || 0) < MIN_PERSONA_ITEMS
          );
          const missingSection =
            afterState.recentVibeItems.length < MIN_RECENT_VIBE ||
            (afterState.upcomingData.movies.length === 0 && afterState.upcomingData.series.length === 0) ||
            (sectionPresence.movies && exploreMoviesCount < MIN_EXPLORE_PER_TYPE) ||
            (sectionPresence.series && exploreTvCount < MIN_EXPLORE_PER_TYPE) ||
            personaBelowMin;

          if (res.data.is_stale && missingSection && autoHealAttempts < 3) {
            autoHealAttempts += 1;
            if (autoHealTimer) clearTimeout(autoHealTimer);
            autoHealTimer = setTimeout(() => {
              autoHealTimer = null;
              get().fetchFeed(true, { preserveOrder: true });
            }, 9000);
          } else if (!missingSection) {
            autoHealAttempts = 0;
          }
        }
      } catch (error) {
        console.error("Erro ao carregar feed unificado de recomendações:", error);
      } finally {
        set({
          isLoadingExplore: false,
          isLoadingRecentVibe: false,
          isLoadingUpcoming: false,
          isLoadingPersonas: false,
        });
        inflightFeedPromise = null;
        if (pendingForcedFollowUp) {
          const followUpOpts = pendingForcedFollowUp;
          pendingForcedFollowUp = null;
          get().fetchFeed(true, followUpOpts);
        }
      }
    })();

    return inflightFeedPromise;
  },

  // Delegações transparentes para a requisição unificada
  fetchExplore: async (force = false) => {
    return get().fetchFeed(force);
  },

  fetchUpcoming: async (force = false) => {
    return get().fetchFeed(force);
  },

  fetchPersonas: async (force = false) => {
    return get().fetchFeed(force);
  },

  refreshExploreBatch: async (mediaType, excludeIds) => {
    if (inflightRefreshPromises[mediaType]) {
      return inflightRefreshPromises[mediaType]!;
    }

    const flagKey = mediaType === "movie" ? "isRefreshingMovies" : "isRefreshingSeries";
    set({ [flagKey]: true } as Partial<ExploreStoreState>);

    const promise = (async () => {
      try {
        const res = await api.post<{
          items: RecommendationItem[];
          refreshed: boolean;
          fresh_count?: number;
        }>("/api/recommendations/explore/refresh-batch", {
          media_type: mediaType,
          exclude_ids: excludeIds,
          limit: 25,
        });

        const nextItems = res.data?.items || [];
        if (nextItems.length > 0) {
          const nowTs = Date.now();
          set((state) => {
            const others = state.exploreItems.filter((i) => i.media_type !== mediaType);
            return {
              exploreItems: mediaType === "movie" ? [...nextItems, ...others] : [...others, ...nextItems],
              lastFetchedFeed: nowTs,
              lastFetchedExplore: nowTs,
            };
          });
        }
        return {
          refreshed: Boolean(res.data?.refreshed),
          count: nextItems.length,
        };
      } catch (error) {
        console.error(`Erro ao renovar lote de ${mediaType}:`, error);
        return { refreshed: false, count: 0 };
      } finally {
        set({ [flagKey]: false } as Partial<ExploreStoreState>);
        inflightRefreshPromises[mediaType] = null;
      }
    })();

    inflightRefreshPromises[mediaType] = promise;
    return promise;
  },

  hasRecommendationItem: (itemId: number, mediaType?: "movie" | "tv") => {
    const state = get();
    const numId = Number(itemId);
    if (!numId || Number.isNaN(numId)) return false;

    if (state.exploreItems.some((i) => matchesMediaTarget(i, numId, mediaType))) {
      return true;
    }
    if (state.recentVibeItems.some((i) => matchesMediaTarget(i, numId, mediaType))) {
      return true;
    }
    if (state.upcomingData.movies.some((i) => matchesMediaTarget(i, numId, mediaType, "movie"))) {
      return true;
    }
    if (state.upcomingData.series.some((i) => matchesMediaTarget(i, numId, mediaType, "tv"))) {
      return true;
    }
    for (const p of state.personasData) {
      if ((p.recommendations || []).some((i) => matchesMediaTarget(i, numId, mediaType))) {
        return true;
      }
    }
    return false;
  },

  animateAndEjectItem: (itemId: number, mediaType?: "movie" | "tv") => {
    const numId = Number(itemId);
    if (!numId || Number.isNaN(numId)) return;

    markRecentlyEjected(numId, mediaType);
    const key = buildExploreMediaKey(numId, mediaType);

    // Registra presença prévia das seções antes da ejeção
    const cur = get();
    if (cur.exploreItems.some((i) => i.media_type === "movie")) sectionPresence.movies = true;
    if (cur.exploreItems.some((i) => i.media_type === "tv")) sectionPresence.series = true;
    if (cur.recentVibeItems.length > 0) sectionPresence.vibe = true;
    if (cur.upcomingData.movies.length > 0) sectionPresence.upcomingMovies = true;
    if (cur.upcomingData.series.length > 0) sectionPresence.upcomingSeries = true;
    for (const p of cur.personasData) {
      if (p.recommendations && p.recommendations.length > 0) {
        sectionPresence.personaIds.add(p.id);
      }
    }

    set((state) => ({
      removingKeys: {
        ...state.removingKeys,
        [key]: true,
      },
    }));

    const existingTimer = ejectTimers.get(key);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      ejectTimers.delete(key);
      get().ejectItem(numId, mediaType, { skipAutoReplenish: true });
    }, 300);

    ejectTimers.set(key, timer);
  },

  ejectItem: (
    itemId: number,
    mediaType?: "movie" | "tv",
    options?: EjectItemOptions
  ) => {
    const numId = Number(itemId);
    if (!numId || Number.isNaN(numId)) return;

    markRecentlyEjected(numId, mediaType);
    const key = buildExploreMediaKey(numId, mediaType);
    const existingTimer = ejectTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      ejectTimers.delete(key);
    }

    const prev = get();
    if (prev.exploreItems.some((i) => i.media_type === "movie")) sectionPresence.movies = true;
    if (prev.exploreItems.some((i) => i.media_type === "tv")) sectionPresence.series = true;
    if (prev.recentVibeItems.length > 0) sectionPresence.vibe = true;
    if (prev.upcomingData.movies.length > 0) sectionPresence.upcomingMovies = true;
    if (prev.upcomingData.series.length > 0) sectionPresence.upcomingSeries = true;
    for (const p of prev.personasData) {
      if (p.recommendations && p.recommendations.length > 0) {
        sectionPresence.personaIds.add(p.id);
      }
    }

    set((state) => {
      const nextRemoving = { ...state.removingKeys };
      delete nextRemoving[key];
      delete nextRemoving[`any:${numId}`];
      if (!mediaType) {
        delete nextRemoving[`movie:${numId}`];
        delete nextRemoving[`tv:${numId}`];
      }

      return {
        removingKeys: nextRemoving,
        exploreItems: state.exploreItems.filter(
          (i) => !matchesMediaTarget(i, numId, mediaType)
        ),
        recentVibeItems: state.recentVibeItems.filter(
          (i) => !matchesMediaTarget(i, numId, mediaType)
        ),
        upcomingData: {
          movies: state.upcomingData.movies.filter(
            (i) => !matchesMediaTarget(i, numId, mediaType, "movie")
          ),
          series: state.upcomingData.series.filter(
            (i) => !matchesMediaTarget(i, numId, mediaType, "tv")
          ),
        },
        personasData: state.personasData.map((p) => ({
          ...p,
          recommendations: p.recommendations
            ? p.recommendations.filter((i) => !matchesMediaTarget(i, numId, mediaType))
            : [],
        })),
        lastFetchedFeed: null,
        lastFetchedExplore: null,
        lastFetchedUpcoming: null,
        lastFetchedPersonas: null,
      };
    });

    if (!options?.skipAutoReplenish) {
      get().replenishIfNeeded();
    }
  },

  unmarkEjectedItem: (itemId: number, mediaType?: "movie" | "tv") => {
    const numId = Number(itemId);
    if (mediaType === "movie" || mediaType === "tv") {
      recentlyEjectedMap.delete(`${mediaType}:${numId}`);
    } else {
      recentlyEjectedMap.delete(`movie:${numId}`);
      recentlyEjectedMap.delete(`tv:${numId}`);
    }
    const key = buildExploreMediaKey(numId, mediaType);
    const timer = ejectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      ejectTimers.delete(key);
    }
    set((state) => {
      const nextRemoving = { ...state.removingKeys };
      delete nextRemoving[key];
      delete nextRemoving[`any:${numId}`];
      return { removingKeys: nextRemoving };
    });
  },

  replenishIfNeeded: async () => {
    const cur = get();
    const moviesCount = cur.exploreItems.filter((i) => i.media_type === "movie").length;
    const seriesCount = cur.exploreItems.filter((i) => i.media_type === "tv").length;
    const vibeCount = cur.recentVibeItems.length;
    const upMoviesCount = cur.upcomingData.movies.length;
    const upSeriesCount = cur.upcomingData.series.length;
    const anyPersonaLow = cur.personasData.some(
      (p) =>
        sectionPresence.personaIds.has(p.id) &&
        (p.recommendations?.length || 0) < MIN_PERSONA_ITEMS + REPLENISH_BUFFER
    );

    const needsReplenish =
      (sectionPresence.movies && moviesCount < MIN_EXPLORE_PER_TYPE + REPLENISH_BUFFER) ||
      (sectionPresence.series && seriesCount < MIN_EXPLORE_PER_TYPE + REPLENISH_BUFFER) ||
      (sectionPresence.vibe && vibeCount < MIN_RECENT_VIBE + REPLENISH_BUFFER) ||
      (sectionPresence.upcomingMovies && upMoviesCount < MIN_UPCOMING_PER_TYPE + REPLENISH_BUFFER) ||
      (sectionPresence.upcomingSeries && upSeriesCount < MIN_UPCOMING_PER_TYPE + REPLENISH_BUFFER) ||
      anyPersonaLow;

    if (needsReplenish) {
      await get().fetchFeed(true, { preserveOrder: true });
    }
  },

  dismissItem: (itemId: number, mediaType?: "movie" | "tv") => {
    get().ejectItem(itemId, mediaType);
  },

  invalidateFeedCache: () => {
    set({
      lastFetchedFeed: null,
      lastFetchedExplore: null,
      lastFetchedUpcoming: null,
      lastFetchedPersonas: null,
    });
  },

  clearStore: () => {
    if (autoHealTimer) {
      clearTimeout(autoHealTimer);
      autoHealTimer = null;
    }
    for (const timer of ejectTimers.values()) {
      clearTimeout(timer);
    }
    ejectTimers.clear();
    recentlyEjectedMap.clear();
    pendingForcedFollowUp = null;
    sectionPresence = {
      movies: false,
      series: false,
      vibe: false,
      upcomingMovies: false,
      upcomingSeries: false,
      personaIds: new Set<string>(),
    };
    autoHealAttempts = 0;
    set({
      exploreItems: [],
      recentVibeItems: [],
      upcomingData: { movies: [], series: [] },
      personasData: [],
      removingKeys: {},
      isLoadingExplore: true,
      isLoadingRecentVibe: true,
      isLoadingUpcoming: true,
      isLoadingPersonas: true,
      isRefreshingMovies: false,
      isRefreshingSeries: false,
      lastFetchedFeed: null,
      lastFetchedExplore: null,
      lastFetchedUpcoming: null,
      lastFetchedPersonas: null,
    });
  },
}));
