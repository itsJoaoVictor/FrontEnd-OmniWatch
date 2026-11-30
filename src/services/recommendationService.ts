import { api } from "@/lib/axios";
import type { MatchScoreData } from "@/components/details/MatchBreakdownSheet";
import { useMyListStore } from "@/store/useMyListStore";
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
}

// Cache em memória escopado pela revisão da lista do usuário para evitar recálculos redundantes na sessão
let cachedRevision = -1;
const matchScoreMemoryCache = new Map<string, MatchScoreData | null>();

function ensureCacheRevision(): void {
  const currentRevision = useMyListStore.getState().listRevision;
  if (cachedRevision !== currentRevision) {
    matchScoreMemoryCache.clear();
    cachedRevision = currentRevision;
  }
}

export function buildMatchScoreKey(mediaType: "movie" | "tv", tmdbId: number): string {
  return `${mediaType}-${tmdbId}`;
}

export function getCachedMatchScore(
  mediaType: "movie" | "tv",
  tmdbId: number
): MatchScoreData | null | undefined {
  ensureCacheRevision();
  return matchScoreMemoryCache.get(buildMatchScoreKey(mediaType, tmdbId));
}

export async function getItemMatchScore(
  mediaType: "movie" | "tv",
  tmdbId: number
): Promise<MatchScoreData | null> {
  ensureCacheRevision();
  const key = buildMatchScoreKey(mediaType, tmdbId);
  if (matchScoreMemoryCache.has(key)) {
    return matchScoreMemoryCache.get(key) ?? null;
  }

  try {
    const res = await api.get<MatchScoreData>(
      `/api/recommendations/score/${mediaType}/${tmdbId}`
    );
    const value =
      res.status === 200 && res.data && res.data.match_score > 0 ? res.data : null;
    ensureCacheRevision();
    matchScoreMemoryCache.set(key, value);
    return value;
  } catch {
    return null;
  }
}

export async function getBatchMatchScores(
  targets: BatchScoreTarget[]
): Promise<Record<string, MatchScoreData | null>> {
  ensureCacheRevision();
  const result: Record<string, MatchScoreData | null> = {};
  const missing: BatchScoreTarget[] = [];
  const seenMissing = new Set<string>();

  for (const target of targets) {
    const mediaType = target.media_type === "tv" ? "tv" : "movie";
    const key = buildMatchScoreKey(mediaType, target.tmdb_id);
    if (matchScoreMemoryCache.has(key)) {
      result[key] = matchScoreMemoryCache.get(key) ?? null;
    } else if (!seenMissing.has(key)) {
      seenMissing.add(key);
      missing.push({ tmdb_id: target.tmdb_id, media_type: mediaType });
    }
  }

  if (missing.length === 0) {
    return result;
  }

  const BATCH_CHUNK_SIZE = 50;
  for (let i = 0; i < missing.length; i += BATCH_CHUNK_SIZE) {
    const chunk = missing.slice(i, i + BATCH_CHUNK_SIZE);
    try {
      const res = await api.post<BatchScoresResponse>("/api/recommendations/score/batch", {
        items: chunk,
      });
      const incoming = res.data?.scores ?? {};
      ensureCacheRevision();

      for (const target of chunk) {
        const key = buildMatchScoreKey(target.media_type, target.tmdb_id);
        const rawScore = incoming[key];
        const normalized =
          rawScore && typeof rawScore.match_score === "number" && rawScore.match_score > 0
            ? rawScore
            : null;
        matchScoreMemoryCache.set(key, normalized);
        result[key] = normalized;
      }
    } catch {
      for (const target of chunk) {
        const key = buildMatchScoreKey(target.media_type, target.tmdb_id);
        result[key] = null;
      }
    }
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
