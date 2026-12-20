import { api } from "@/lib/axios";
import type { MatchScoreData } from "@/components/details/MatchBreakdownSheet";
import { useMyListStore } from "@/store/useMyListStore";
import { useUserStore } from "@/store/useUserStore";
import { TogetherResponse } from "@/types/recommendation";

export interface TogetherParams {
  friend_id: string;
  unseen_mode?: "one" | "both";
  media_type?: "all" | "movie" | "tv";
  genre_id?: number | null;
  min_vote_average?: number | null;
  limit?: number;
}

export interface BatchScoreTarget {
  tmdb_id: number;
  media_type: "movie" | "tv";
}

interface BatchScoresResponse {
  scores: Record<string, MatchScoreData>;
  profile_fingerprint?: string;
}

interface PersistedMatchScoreEntry {
  match_score: number;
  match_tags: string[];
  is_preliminary?: boolean;
  backdrop_path?: string | null;
  has_breakdown?: boolean;
  updated_at: number;
}

interface MemoryMatchScoreEntry {
  data: MatchScoreData | null;
  hasBreakdownHint: boolean;
  verifiedRevision: number;
  updatedAt: number;
}

const LEGACY_STORAGE_PREFIX = "omniwatch:match-scores:v1:";
const STORAGE_PREFIX = "omniwatch:match-scores:v2:";
const MAX_PERSISTED_SCORES = 300;

let hydratedScope = "";
const matchScoreMemoryCache = new Map<string, MemoryMatchScoreEntry>();

function getActiveUserScope(): string {
  return useUserStore.getState().user?.id || "default";
}

function getCurrentListRevision(): number {
  return useMyListStore.getState().listRevision;
}

function hydratePersistentScoresIfNeeded(): void {
  if (typeof window === "undefined") return;
  const scope = getActiveUserScope();
  if (hydratedScope === scope) return;

  matchScoreMemoryCache.clear();
  hydratedScope = scope;

  try {
    window.localStorage.removeItem(`${LEGACY_STORAGE_PREFIX}${scope}`);
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${scope}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, PersistedMatchScoreEntry>;
    if (!parsed || typeof parsed !== "object") return;

    for (const [key, item] of Object.entries(parsed)) {
      if (!item || typeof item.match_score !== "number" || item.match_score <= 0) {
        continue;
      }
      matchScoreMemoryCache.set(key, {
        data: {
          match_score: item.match_score,
          match_tags: Array.isArray(item.match_tags) ? item.match_tags : [],
          is_preliminary: item.is_preliminary,
          backdrop_path: item.backdrop_path ?? null,
        },
        hasBreakdownHint: Boolean(item.has_breakdown),
        verifiedRevision: -1, // Força revalidação silenciosa em background mantendo a % visível
        updatedAt: item.updated_at || 0,
      });
    }
  } catch {
    // Ignora falhas de leitura/parse no localStorage
  }
}

function persistScoresToStorage(): void {
  if (typeof window === "undefined") return;
  const scope = hydratedScope || getActiveUserScope();

  try {
    const entries: Array<[string, MemoryMatchScoreEntry]> = [];
    for (const [key, entry] of matchScoreMemoryCache.entries()) {
      if (entry.data && entry.data.match_score > 0) {
        entries.push([key, entry]);
      }
    }

    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const trimmed = entries.slice(0, MAX_PERSISTED_SCORES);

    const payload: Record<string, PersistedMatchScoreEntry> = {};
    for (const [key, entry] of trimmed) {
      if (!entry.data) continue;
      payload[key] = {
        match_score: entry.data.match_score,
        match_tags: entry.data.match_tags ?? [],
        is_preliminary: entry.data.is_preliminary,
        backdrop_path: entry.data.backdrop_path ?? null,
        has_breakdown: Boolean(entry.data.breakdown) || entry.hasBreakdownHint,
        updated_at: entry.updatedAt,
      };
    }

    window.localStorage.setItem(`${STORAGE_PREFIX}${scope}`, JSON.stringify(payload));
  } catch {
    // Ignora caso quota de armazenamento esteja cheia
  }
}

export function buildMatchScoreKey(mediaType: "movie" | "tv", tmdbId: number): string {
  return `${mediaType}-${tmdbId}`;
}

export function getRoundedMatchPercent(
  data: MatchScoreData | null | undefined
): number | null {
  if (!data || typeof data.match_score !== "number" || data.match_score <= 0) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(data.match_score)));
}

export function getCachedMatchScore(
  mediaType: "movie" | "tv",
  tmdbId: number
): MatchScoreData | null | undefined {
  hydratePersistentScoresIfNeeded();
  const entry = matchScoreMemoryCache.get(buildMatchScoreKey(mediaType, tmdbId));
  return entry ? entry.data : undefined;
}

export function hasCachedBreakdownHint(
  mediaType: "movie" | "tv",
  tmdbId: number
): boolean {
  hydratePersistentScoresIfNeeded();
  const entry = matchScoreMemoryCache.get(buildMatchScoreKey(mediaType, tmdbId));
  if (!entry || !entry.data) return false;
  return Boolean(entry.data.breakdown) || entry.hasBreakdownHint;
}

export function isMatchScoreFreshInSession(
  mediaType: "movie" | "tv",
  tmdbId: number
): boolean {
  hydratePersistentScoresIfNeeded();
  const entry = matchScoreMemoryCache.get(buildMatchScoreKey(mediaType, tmdbId));
  if (!entry) return false;
  if (entry.verifiedRevision !== getCurrentListRevision()) return false;
  if (entry.data && entry.hasBreakdownHint && !entry.data.breakdown) return false;
  return true;
}

export async function getItemMatchScore(
  mediaType: "movie" | "tv",
  tmdbId: number,
  forceRefresh = false
): Promise<MatchScoreData | null> {
  hydratePersistentScoresIfNeeded();
  const key = buildMatchScoreKey(mediaType, tmdbId);
  const existing = matchScoreMemoryCache.get(key);
  const currentRev = getCurrentListRevision();

  if (
    !forceRefresh &&
    existing &&
    existing.verifiedRevision === currentRev &&
    (!existing.data || Boolean(existing.data.breakdown) || !existing.hasBreakdownHint)
  ) {
    return existing.data;
  }

  try {
    const res = await api.get<MatchScoreData>(
      `/api/recommendations/score/${mediaType}/${tmdbId}`
    );
    const value =
      res.status === 200 && res.data && res.data.match_score > 0 ? res.data : null;

    const prevRounded = getRoundedMatchPercent(existing?.data);
    const nextRounded = getRoundedMatchPercent(value);
    const prevTagsSig = (existing?.data?.match_tags ?? []).join("|");
    const nextTagsSig = (value?.match_tags ?? []).join("|");

    matchScoreMemoryCache.set(key, {
      data: value,
      hasBreakdownHint: Boolean(value?.breakdown),
      verifiedRevision: getCurrentListRevision(),
      updatedAt: Date.now(),
    });

    if (prevRounded !== nextRounded || prevTagsSig !== nextTagsSig) {
      persistScoresToStorage();
    }
    return value;
  } catch {
    return existing?.data ?? null;
  }
}

export async function getBatchMatchScores(
  targets: BatchScoreTarget[]
): Promise<Record<string, MatchScoreData | null>> {
  hydratePersistentScoresIfNeeded();
  const currentRev = getCurrentListRevision();
  const result: Record<string, MatchScoreData | null> = {};
  const toRevalidate: BatchScoreTarget[] = [];
  const seenKeys = new Set<string>();

  for (const target of targets) {
    const mediaType = target.media_type === "tv" ? "tv" : "movie";
    const key = buildMatchScoreKey(mediaType, target.tmdb_id);
    const existing = matchScoreMemoryCache.get(key);

    if (existing) {
      result[key] = existing.data;
    }

    const isFresh =
      existing &&
      existing.verifiedRevision === currentRev &&
      (!existing.data || Boolean(existing.data.breakdown) || !existing.hasBreakdownHint);

    if (!isFresh && !seenKeys.has(key)) {
      seenKeys.add(key);
      toRevalidate.push({ tmdb_id: target.tmdb_id, media_type: mediaType });
    }
  }

  if (toRevalidate.length === 0) {
    return result;
  }

  let shouldPersistStorage = false;
  const BATCH_CHUNK_SIZE = 50;

  for (let i = 0; i < toRevalidate.length; i += BATCH_CHUNK_SIZE) {
    const chunk = toRevalidate.slice(i, i + BATCH_CHUNK_SIZE);
    try {
      const res = await api.post<BatchScoresResponse>("/api/recommendations/score/batch", {
        items: chunk,
      });
      const incoming = res.data?.scores ?? {};
      const verifiedRev = getCurrentListRevision();
      const now = Date.now();

      for (const target of chunk) {
        const key = buildMatchScoreKey(target.media_type, target.tmdb_id);
        const prevEntry = matchScoreMemoryCache.get(key);
        const rawScore = incoming[key];
        const normalized =
          rawScore && typeof rawScore.match_score === "number" && rawScore.match_score > 0
            ? rawScore
            : null;

        const prevRounded = getRoundedMatchPercent(prevEntry?.data);
        const nextRounded = getRoundedMatchPercent(normalized);
        const prevTagsSig = (prevEntry?.data?.match_tags ?? []).join("|");
        const nextTagsSig = (normalized?.match_tags ?? []).join("|");
        if (
          prevRounded !== nextRounded ||
          prevTagsSig !== nextTagsSig ||
          (!prevEntry && normalized)
        ) {
          shouldPersistStorage = true;
        }

        matchScoreMemoryCache.set(key, {
          data: normalized,
          hasBreakdownHint: Boolean(normalized?.breakdown),
          verifiedRevision: verifiedRev,
          updatedAt: now,
        });
        result[key] = normalized;
      }
    } catch {
      for (const target of chunk) {
        const key = buildMatchScoreKey(target.media_type, target.tmdb_id);
        if (!(key in result)) {
          result[key] = matchScoreMemoryCache.get(key)?.data ?? null;
        }
      }
    }
  }

  if (shouldPersistStorage) {
    persistScoresToStorage();
  }

  return result;
}

export async function getTogetherRecommendations(params: TogetherParams): Promise<TogetherResponse> {
  const query = new URLSearchParams();
  query.append("friend_id", params.friend_id);
  if (params.unseen_mode) query.append("unseen_mode", params.unseen_mode);
  if (params.media_type) query.append("media_type", params.media_type);
  if (params.genre_id !== undefined && params.genre_id !== null) {
    query.append("genre_id", String(params.genre_id));
  }
  if (params.min_vote_average !== undefined && params.min_vote_average !== null) {
    query.append("min_vote_average", String(params.min_vote_average));
  }
  if (params.limit) {
    query.append("limit", String(params.limit));
  }

  const response = await api.get<TogetherResponse>(`/api/recommendations/together?${query.toString()}`);
  return response.data;
}
