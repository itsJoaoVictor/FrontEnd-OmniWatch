"use client";

import { createElement, useEffect, useRef, type ReactNode } from "react";
import { api } from "@/lib/axios";

export type RecommendationEventType =
  | "impression"
  | "click"
  | "add_to_list"
  | "completed_high"
  | "dismiss";

export type RecommendationCarouselType =
  | "explore"
  | "recent_vibe"
  | "persona"
  | "together";

export interface RecommendationTelemetryEvent {
  tmdb_id: number;
  media_type: "movie" | "tv";
  event_type: RecommendationEventType;
  carousel_type: RecommendationCarouselType;
  position: number;
  score_presented?: number | null;
}

const FLUSH_DEBOUNCE_MS = 5000;
const MAX_BATCH_SIZE = 20;
const IMPRESSION_DWELL_MS = 1500;
const IMPRESSION_THRESHOLD = 0.5;

let eventQueue: RecommendationTelemetryEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let listenersAttached = false;
const sentImpressionKeys = new Set<string>();

function buildImpressionKey(ev: RecommendationTelemetryEvent): string {
  return `${ev.carousel_type}:${ev.media_type}:${ev.tmdb_id}`;
}

export function flushRecommendationEvents(useKeepAlive = false): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (eventQueue.length === 0) return;

  const batch = eventQueue.splice(0, eventQueue.length);

  if (useKeepAlive && typeof window !== "undefined" && typeof fetch === "function") {
    const baseUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
    try {
      void fetch(`${baseUrl}/api/recommendations/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        keepalive: true,
        body: JSON.stringify({ events: batch }),
      }).catch(() => {});
      return;
    } catch {
      // Fallback silencioso para axios abaixo
    }
  }

  void api.post("/api/recommendations/events", { events: batch }).catch(() => {
    // Telemetria nunca deve quebrar a experiência do usuário
  });
}

function ensureLifecycleListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  listenersAttached = true;

  window.addEventListener("pagehide", () => {
    flushRecommendationEvents(true);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushRecommendationEvents(true);
    }
  });
}

export function trackRecommendationEvent(event: RecommendationTelemetryEvent): void {
  if (typeof window === "undefined") return;
  if (!event.tmdb_id || event.tmdb_id <= 0) return;

  ensureLifecycleListeners();

  if (event.event_type === "impression") {
    const key = buildImpressionKey(event);
    if (sentImpressionKeys.has(key)) return;
    sentImpressionKeys.add(key);
  }

  eventQueue.push({
    tmdb_id: Number(event.tmdb_id),
    media_type: event.media_type === "tv" ? "tv" : "movie",
    event_type: event.event_type,
    carousel_type: event.carousel_type,
    position: Math.max(0, Math.round(event.position || 0)),
    score_presented:
      typeof event.score_presented === "number" && Number.isFinite(event.score_presented)
        ? Math.round(event.score_presented * 10) / 10
        : null,
  });

  if (eventQueue.length >= MAX_BATCH_SIZE) {
    flushRecommendationEvents(false);
    return;
  }

  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushRecommendationEvents(false);
    }, FLUSH_DEBOUNCE_MS);
  }
}

export interface UseImpressionOptions {
  tmdbId: number;
  mediaType: "movie" | "tv";
  carouselType: RecommendationCarouselType;
  position: number;
  scorePresented?: number | null;
  enabled?: boolean;
}

/**
 * Registra `impression` apenas quando o card permanece >= 50% visível por >= 1.5s.
 */
export function useRecommendationImpressionRef({
  tmdbId,
  mediaType,
  carouselType,
  position,
  scorePresented,
  enabled = true,
}: UseImpressionOptions) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
      return;
    }
    const el = elementRef.current;
    if (!el || !tmdbId) return;

    const key = `${carouselType}:${mediaType}:${tmdbId}`;
    if (sentImpressionKeys.has(key)) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;

        if (entry.isIntersecting && entry.intersectionRatio >= IMPRESSION_THRESHOLD) {
          if (!timerRef.current) {
            timerRef.current = setTimeout(() => {
              timerRef.current = null;
              trackRecommendationEvent({
                tmdb_id: tmdbId,
                media_type: mediaType,
                event_type: "impression",
                carousel_type: carouselType,
                position,
                score_presented: scorePresented,
              });
              observer.disconnect();
            }, IMPRESSION_DWELL_MS);
          }
        } else if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      },
      { threshold: IMPRESSION_THRESHOLD }
    );

    observer.observe(el);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      observer.disconnect();
    };
  }, [tmdbId, mediaType, carouselType, position, scorePresented, enabled]);

  return elementRef;
}

/**
 * Hook/componente leve para envolver qualquer card de recomendação sem alterar layout (`display: contents`).
 */
export function TelemetryCardWrapper({
  children,
  tmdbId,
  mediaType,
  carouselType,
  position,
  scorePresented,
  className,
}: UseImpressionOptions & { children: ReactNode; className?: string }) {
  const ref = useRecommendationImpressionRef({
    tmdbId,
    mediaType,
    carouselType,
    position,
    scorePresented,
  });

  return createElement("div", { ref, className }, children);
}
