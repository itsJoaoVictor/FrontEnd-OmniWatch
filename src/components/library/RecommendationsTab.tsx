"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { formatDistanceToNow, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  Film,
  Tv,
  CheckCircle2,
  Clock,
  Quote,
  Send,
  X,
  Plus,
  Loader2,
  EyeOff,
  Play,
  Inbox,
  Star,
  Trash2,
  Activity,
  ChevronRight,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { PosterImage } from "@/components/shared/PosterImage";
import {
  MatchBreakdownSheet,
  type MatchScoreBreakdown,
  type MatchScoreData,
} from "@/components/details/MatchBreakdownSheet";
import { useMyListStore, SavedItem } from "@/store/useMyListStore";
import { friendsService } from "@/services/friendsService";
import {
  buildMatchScoreKey,
  getBatchMatchScores,
  getCachedMatchScore,
  getItemMatchScore,
  getRoundedMatchPercent,
  hasCachedBreakdownHint,
  isMatchScoreFreshInSession,
} from "@/services/recommendationService";
import { FriendRecommendationItem } from "@/types/friends";
import { cn } from "@/lib/utils";

function isRecommendationInList(
  rec: FriendRecommendationItem,
  itemsMap: Record<string | number, SavedItem>,
  ignoreTemp = false
): boolean {
  if (rec.in_user_list) return true;
  const savedItem = itemsMap[rec.tmdb_id];
  if (!savedItem) return false;
  if (ignoreTemp && savedItem.id?.startsWith("temp-")) return false;
  return !savedItem.media_type || savedItem.media_type === rec.media_type;
}

function buildRecommendationsSignature(items: FriendRecommendationItem[]): string {
  return items
    .map(
      (r) =>
        `${r.id}:${r.status}:${r.in_user_list ? 1 : 0}:${r.user_list_status ?? ""}:${r.updated_at}`
    )
    .join("|");
}

interface RecommendationsTabProps {
  onPendingCountChange?: (count: number) => void;
}

interface ActiveMatchBreakdown {
  tmdbId: number;
  mediaType: "movie" | "tv";
  title: string;
  backdropPath: string | null;
  breakdown: MatchScoreBreakdown;
}

export function RecommendationsTab({ onPendingCountChange }: RecommendationsTabProps) {
  const [subTab, setSubTab] = useState<"pending" | "history" | "sent">("pending");
  const [recommendations, setRecommendations] = useState<FriendRecommendationItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [processingAction, setProcessingAction] = useState<"restore" | "remove" | null>(null);
  const [isClearingDismissed, setIsClearingDismissed] = useState(false);
  const [scoresByKey, setScoresByKey] = useState<Record<string, MatchScoreData | null>>({});
  const [isLoadingScores, setIsLoadingScores] = useState(false);
  const [loadingBreakdownKey, setLoadingBreakdownKey] = useState<string | null>(null);
  const [activeBreakdown, setActiveBreakdown] = useState<ActiveMatchBreakdown | null>(null);
  const activeScoreRequestsRef = useRef(0);

  const { items: myItems, addToList, listRevision } = useMyListStore();

  const handleSubTabChange = (nextTab: "pending" | "history" | "sent") => {
    if (nextTab === subTab) return;
    const cachedTabItems = friendsService.getCachedRecommendationsTab(nextTab);
    if (cachedTabItems !== undefined) {
      setRecommendations(cachedTabItems);
      setIsLoading(false);
    } else {
      setIsLoading(true);
    }
    setSubTab(nextTab);
  };

  const handleOpenBreakdown = async (
    rec: FriendRecommendationItem,
    fallbackScore: MatchScoreData
  ) => {
    const key = buildMatchScoreKey(rec.media_type, rec.tmdb_id);
    const latestInMemory = getCachedMatchScore(rec.media_type, rec.tmdb_id);
    const readyBreakdown = latestInMemory?.breakdown ?? fallbackScore.breakdown;

    if (readyBreakdown) {
      setActiveBreakdown({
        tmdbId: rec.tmdb_id,
        mediaType: rec.media_type,
        title: rec.media_title,
        backdropPath:
          latestInMemory?.backdrop_path ?? fallbackScore.backdrop_path ?? null,
        breakdown: readyBreakdown,
      });
      return;
    }

    setLoadingBreakdownKey(key);
    try {
      const fetched = await getItemMatchScore(rec.media_type, rec.tmdb_id, true);
      if (fetched?.breakdown) {
        setActiveBreakdown({
          tmdbId: rec.tmdb_id,
          mediaType: rec.media_type,
          title: rec.media_title,
          backdropPath: fetched.backdrop_path ?? fallbackScore.backdrop_path ?? null,
          breakdown: fetched.breakdown,
        });
      }
    } finally {
      setLoadingBreakdownKey(null);
    }
  };

  useEffect(() => {
    let cancelled = false;

    async function loadCompatibilityScores(items: FriendRecommendationItem[]) {
      if (items.length === 0) {
        return;
      }

      // Hidrata instantaneamente do cache (memória/localStorage) sem mostrar skeleton nos conhecidos
      const initialFromCache: Record<string, MatchScoreData | null> = {};
      let hasCompletelyUncachedItem = false;
      let needsBackgroundRevalidation = false;

      for (const item of items) {
        const key = buildMatchScoreKey(item.media_type, item.tmdb_id);
        const cached = getCachedMatchScore(item.media_type, item.tmdb_id);
        if (cached !== undefined) {
          initialFromCache[key] = cached;
        } else {
          hasCompletelyUncachedItem = true;
        }

        if (!isMatchScoreFreshInSession(item.media_type, item.tmdb_id)) {
          needsBackgroundRevalidation = true;
        }
      }

      if (!cancelled && Object.keys(initialFromCache).length > 0) {
        setScoresByKey((prev) => {
          const patch: Record<string, MatchScoreData | null> = {};
          for (const [key, cachedVal] of Object.entries(initialFromCache)) {
            const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
            if (!hasPrev) {
              patch[key] = cachedVal;
            } else if (
              getRoundedMatchPercent(prev[key]) !== getRoundedMatchPercent(cachedVal)
            ) {
              patch[key] = cachedVal;
            }
          }
          return Object.keys(patch).length > 0 ? { ...prev, ...patch } : prev;
        });
      }

      if (!needsBackgroundRevalidation) {
        return;
      }

      activeScoreRequestsRef.current += 1;
      if (!cancelled && hasCompletelyUncachedItem) {
        setIsLoadingScores(true);
      }

      try {
        const batchScores = await getBatchMatchScores(
          items.map((item) => ({
            tmdb_id: item.tmdb_id,
            media_type: item.media_type,
          }))
        );
        if (!cancelled) {
          // Atualiza o estado visual SOMENTE quando o item era inédito ou quando a % arredondada mudou
          setScoresByKey((prev) => {
            const changedPatch: Record<string, MatchScoreData | null> = {};
            for (const [key, nextVal] of Object.entries(batchScores)) {
              const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
              if (!hasPrev) {
                changedPatch[key] = nextVal;
                continue;
              }
              const prevPct = getRoundedMatchPercent(prev[key]);
              const nextPct = getRoundedMatchPercent(nextVal);
              if (prevPct !== nextPct) {
                changedPatch[key] = nextVal;
              }
            }
            return Object.keys(changedPatch).length > 0
              ? { ...prev, ...changedPatch }
              : prev;
          });
        }
      } finally {
        activeScoreRequestsRef.current = Math.max(0, activeScoreRequestsRef.current - 1);
        if (activeScoreRequestsRef.current === 0) {
          setIsLoadingScores(false);
        }
      }
    }

    async function fetchRecommendationsForTab() {
      await Promise.resolve();
      if (cancelled) return;

      const cachedTabItems = friendsService.getCachedRecommendationsTab(subTab);
      if (cachedTabItems !== undefined) {
        setRecommendations((prev) =>
          buildRecommendationsSignature(prev) ===
          buildRecommendationsSignature(cachedTabItems)
            ? prev
            : cachedTabItems
        );
        setIsLoading(false);
        if (subTab !== "sent") {
          void loadCompatibilityScores(cachedTabItems);
        }
      }

      try {
        if (subTab === "sent") {
          const data = await friendsService.getSentRecommendations("all");
          friendsService.setCachedRecommendationsTab("sent", data);
          if (!cancelled) {
            setRecommendations((prev) =>
              buildRecommendationsSignature(prev) ===
              buildRecommendationsSignature(data)
                ? prev
                : data
            );
          }
          return;
        }

        const data = await friendsService.getReceivedRecommendations(subTab);
        let visibleItems = data;

        if (subTab === "pending") {
          const currentStoreItems = useMyListStore.getState().items;
          const alreadySaved = data.filter((rec) =>
            isRecommendationInList(rec, currentStoreItems, true)
          );
          const stillPending = data.filter(
            (rec) => !isRecommendationInList(rec, currentStoreItems, true)
          );

          if (alreadySaved.length > 0) {
            await Promise.allSettled(
              alreadySaved.map((rec) =>
                friendsService.updateRecommendationStatus(rec.id, "accepted")
              )
            );
          }

          visibleItems = stillPending;
          friendsService.setCachedRecommendationsTab("pending", stillPending);
          if (!cancelled) {
            setRecommendations((prev) =>
              buildRecommendationsSignature(prev) ===
              buildRecommendationsSignature(stillPending)
                ? prev
                : stillPending
            );
            onPendingCountChange?.(stillPending.length);
          }
        } else {
          friendsService.setCachedRecommendationsTab("history", data);
          if (!cancelled) {
            setRecommendations((prev) =>
              buildRecommendationsSignature(prev) ===
              buildRecommendationsSignature(data)
                ? prev
                : data
            );
          }
        }

        if (!cancelled) {
          void loadCompatibilityScores(visibleItems);
        }
      } catch (err) {
        if (!cancelled && cachedTabItems === undefined) {
          console.error("Erro ao carregar recomendações:", err);
          toast.add({
            title: "Erro",
            description: "Erro ao carregar indicações de amigos.",
            type: "error",
          });
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void fetchRecommendationsForTab();

    return () => {
      cancelled = true;
    };
  }, [subTab, listRevision, onPendingCountChange]);

  // Ação rápida: Adicionar à Minha Lista como "plan_to_watch" (ou confirmar aceite se já estiver na lista)
  const handleQuickAdd = async (rec: FriendRecommendationItem) => {
    setProcessingId(rec.id);
    const alreadySaved = isRecommendationInList(rec, myItems);
    try {
      if (!alreadySaved) {
        await addToList(rec.tmdb_id, rec.media_type, {
          title: rec.media_title,
          poster_path: rec.media_poster_path,
          release_date: rec.media_release_date,
          status: "plan_to_watch",
        });
      }

      // Atualiza o status da recomendação para 'accepted'
      const updatedRec = await friendsService.updateRecommendationStatus(rec.id, "accepted");
      toast.add({
        title: alreadySaved ? "Indicação aceita" : "Adicionado à Lista",
        description: alreadySaved
          ? `"${rec.media_title}" já estava na sua lista e foi movido para o histórico.`
          : `"${rec.media_title}" foi adicionado à sua lista!`,
        type: "success",
      });

      // Remove da lista pendente local e sincroniza caches de Pendentes e Histórico
      setRecommendations((prev) => {
        const nextPending = prev.filter((r) => r.id !== rec.id);
        friendsService.setCachedRecommendationsTab("pending", nextPending);
        return nextPending;
      });
      const cachedHistory = friendsService.getCachedRecommendationsTab("history");
      if (cachedHistory) {
        friendsService.setCachedRecommendationsTab("history", [
          { ...rec, status: "accepted", in_user_list: true, user_list_status: updatedRec.user_list_status ?? "plan_to_watch" },
          ...cachedHistory.filter((r) => r.id !== rec.id),
        ]);
      }
      onPendingCountChange?.(Math.max(0, recommendations.length - 1));
    } catch (err) {
      console.error("Erro ao adicionar à lista:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível adicionar à lista.",
        type: "error",
      });
    } finally {
      setProcessingId(null);
    }
  };

  // Dispensar indicação
  const handleDismiss = async (rec: FriendRecommendationItem) => {
    setProcessingId(rec.id);
    try {
      await friendsService.updateRecommendationStatus(rec.id, "dismissed");
      toast.add({
        title: "Dispensado",
        description: "Indicação dispensada com sucesso.",
        type: "info",
      });
      setRecommendations((prev) => {
        const nextPending = prev.filter((r) => r.id !== rec.id);
        friendsService.setCachedRecommendationsTab("pending", nextPending);
        return nextPending;
      });
      const cachedHistory = friendsService.getCachedRecommendationsTab("history");
      if (cachedHistory) {
        friendsService.setCachedRecommendationsTab("history", [
          { ...rec, status: "dismissed" },
          ...cachedHistory.filter((r) => r.id !== rec.id),
        ]);
      }
      onPendingCountChange?.(Math.max(0, recommendations.length - 1));
    } catch (err) {
      console.error("Erro ao dispensar indicação:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível dispensar a indicação.",
        type: "error",
      });
    } finally {
      setProcessingId(null);
    }
  };

  // Cancelar indicação enviada pendente
  const handleCancelSent = async (rec: FriendRecommendationItem) => {
    setProcessingId(rec.id);
    try {
      await friendsService.cancelSentRecommendation(rec.id);
      toast.add({
        title: "Indicação cancelada",
        description: `Indicação de "${rec.media_title}" para ${rec.recipient.name} foi cancelada.`,
        type: "info",
      });
      setRecommendations((prev) => {
        const nextSent = prev.filter((r) => r.id !== rec.id);
        friendsService.setCachedRecommendationsTab("sent", nextSent);
        return nextSent;
      });
    } catch (err) {
      console.error("Erro ao cancelar indicação:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível cancelar a indicação.",
        type: "error",
      });
    } finally {
      setProcessingId(null);
    }
  };

  // Voltar atrás no histórico: aceitar uma indicação dispensada e adicioná-la à lista
  const handleRestoreDismissed = async (rec: FriendRecommendationItem) => {
    setProcessingId(rec.id);
    setProcessingAction("restore");
    const alreadySaved = isRecommendationInList(rec, myItems);
    try {
      if (!alreadySaved) {
        await addToList(rec.tmdb_id, rec.media_type, {
          title: rec.media_title,
          poster_path: rec.media_poster_path,
          release_date: rec.media_release_date,
          status: "plan_to_watch",
        });
      }

      const updated = await friendsService.updateRecommendationStatus(rec.id, "accepted");
      setRecommendations((prev) => {
        const nextHistory = prev.map((item) =>
          item.id === rec.id
            ? {
                ...item,
                status: updated.status,
                in_user_list: true,
                user_list_status: updated.user_list_status ?? "plan_to_watch",
              }
            : item
        );
        friendsService.setCachedRecommendationsTab("history", nextHistory);
        return nextHistory;
      });

      toast.add({
        title: "Adicionado à Lista",
        description: `"${rec.media_title}" foi adicionado à sua lista!`,
        type: "success",
      });
    } catch (err) {
      console.error("Erro ao recuperar indicação dispensada:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível adicionar a indicação à sua lista.",
        type: "error",
      });
    } finally {
      setProcessingId(null);
      setProcessingAction(null);
    }
  };

  // Remover item individual do histórico de indicações recebidas
  const handleRemoveHistoryItem = async (rec: FriendRecommendationItem) => {
    setProcessingId(rec.id);
    setProcessingAction("remove");
    try {
      await friendsService.removeReceivedRecommendation(rec.id);
      setRecommendations((prev) => {
        const nextHistory = prev.filter((r) => r.id !== rec.id);
        friendsService.setCachedRecommendationsTab("history", nextHistory);
        return nextHistory;
      });
      toast.add({
        title: "Removido do histórico",
        description: `"${rec.media_title}" foi removido do seu histórico de indicações.`,
        type: "info",
      });
    } catch (err) {
      console.error("Erro ao remover item do histórico:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível remover o item do histórico.",
        type: "error",
      });
    } finally {
      setProcessingId(null);
      setProcessingAction(null);
    }
  };

  // Limpar em lote todas as indicações dispensadas do histórico
  const handleClearDismissedHistory = async () => {
    setIsClearingDismissed(true);
    try {
      const res = await friendsService.clearDismissedReceivedRecommendations();
      setRecommendations((prev) => {
        const nextHistory = prev.filter((r) => r.status !== "dismissed");
        friendsService.setCachedRecommendationsTab("history", nextHistory);
        return nextHistory;
      });
      toast.add({
        title: "Histórico limpo",
        description:
          res.archived_count === 1
            ? "1 indicação dispensada foi removida do histórico."
            : `${res.archived_count} indicações dispensadas foram removidas do histórico.`,
        type: "info",
      });
    } catch (err) {
      console.error("Erro ao limpar dispensados do histórico:", err);
      toast.add({
        title: "Erro",
        description: "Não foi possível limpar as indicações dispensadas.",
        type: "error",
      });
    } finally {
      setIsClearingDismissed(false);
    }
  };

  const dismissedHistoryCount =
    subTab === "history"
      ? recommendations.filter((r) => r.status === "dismissed").length
      : 0;

  const renderSentStatusBadge = (rec: FriendRecommendationItem) => {
    if (rec.user_list_status === "completed" || rec.user_list_status === "watched") {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          <CheckCircle2 className="w-3 h-3" /> Concluído
        </span>
      );
    }
    if (rec.user_list_status === "watching") {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-orange-500/15 text-orange-300 border border-orange-500/30">
          <Play className="w-3 h-3 fill-orange-300" /> Assistindo
        </span>
      );
    }
    if (rec.status === "accepted" || rec.in_user_list) {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
          <CheckCircle2 className="w-3 h-3" /> Adicionado à lista
        </span>
      );
    }
    if (rec.status === "dismissed") {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400 border border-zinc-700">
          <EyeOff className="w-3 h-3" /> Dispensada
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/20">
        <Clock className="w-3 h-3" /> Aguardando
      </span>
    );
  };

  const formatRelativeTime = (dateStr: string) => {
    try {
      return formatDistanceToNow(parseISO(dateStr), {
        addSuffix: true,
        locale: ptBR,
      });
    } catch {
      return "";
    }
  };

  return (
    <div className="space-y-6">
      {/* Sub-abas: Pendentes, Histórico e Enviadas */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={subTab === "pending" ? "default" : "outline"}
            onClick={() => handleSubTabChange("pending")}
            className="text-xs h-8 rounded-lg"
          >
            <Clock className="w-3.5 h-3.5 mr-1.5" />
            Pendentes
            {subTab === "pending" && recommendations.length > 0 && (
              <span className="ml-1.5 px-1.5 py-0.2 rounded-full bg-black/30 text-[10px] font-bold">
                {recommendations.length}
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={subTab === "history" ? "default" : "outline"}
            onClick={() => handleSubTabChange("history")}
            className="text-xs h-8 rounded-lg"
          >
            <CheckCircle2 className="w-3.5 h-3.5 mr-1.5" />
            Histórico
          </Button>
          <Button
            size="sm"
            variant={subTab === "sent" ? "default" : "outline"}
            onClick={() => handleSubTabChange("sent")}
            className="text-xs h-8 rounded-lg"
          >
            <Send className="w-3.5 h-3.5 mr-1.5" />
            Enviadas
            {subTab === "sent" && recommendations.length > 0 && (
              <span className="ml-1.5 px-1.5 py-0.2 rounded-full bg-black/30 text-[10px] font-bold">
                {recommendations.length}
              </span>
            )}
          </Button>
        </div>

        <div className="flex items-center gap-3">
          <p className="text-xs text-zinc-500 hidden sm:block">
            {subTab === "pending"
              ? "Títulos que seus amigos indicaram especialmente para você."
              : subTab === "history"
                ? "Indicações recebidas que você já aceitou ou dispensou."
                : "Histórico de títulos que você indicou para seus amigos."}
          </p>

          {subTab === "history" && dismissedHistoryCount > 0 && (
            <Button
              size="sm"
              variant="outline"
              onClick={handleClearDismissedHistory}
              disabled={isClearingDismissed}
              className="text-xs h-8 rounded-lg text-zinc-300 hover:text-red-400 hover:border-red-500/30"
            >
              {isClearingDismissed ? (
                <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
              ) : (
                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
              )}
              Limpar dispensados ({dismissedHistoryCount})
            </Button>
          )}
        </div>
      </div>

      {/* Conteúdo */}
      {isLoading ? (
        <div className="flex flex-col items-center justify-center py-20 text-zinc-500 gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
          <span className="text-sm">Carregando indicações...</span>
        </div>
      ) : recommendations.length === 0 ? (
        <div className="text-center py-20 px-4 rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/20 max-w-lg mx-auto">
          <div className="w-12 h-12 rounded-full bg-zinc-800 flex items-center justify-center mx-auto mb-3 text-zinc-400">
            {subTab === "pending" ? (
              <Inbox className="w-6 h-6" />
            ) : subTab === "sent" ? (
              <Send className="w-6 h-6" />
            ) : (
              <CheckCircle2 className="w-6 h-6" />
            )}
          </div>
          <h3 className="text-base font-semibold text-white mb-1">
            {subTab === "pending"
              ? "Nenhuma indicação pendente"
              : subTab === "sent"
                ? "Nenhuma indicação enviada"
                : "Seu histórico está vazio"}
          </h3>
          <p className="text-xs text-zinc-400 leading-relaxed max-w-sm mx-auto mb-5">
            {subTab === "pending"
              ? "Quando seus amigos recomendarem filmes ou séries para você, eles aparecerão aqui com recados exclusivos."
              : subTab === "sent"
                ? "Quando você indicar filmes ou séries para seus amigos, poderá acompanhar aqui se eles aceitaram ou já assistiram."
                : "As indicações que você aceitar ou dispensar serão arquivadas aqui para referência futura."}
          </p>
          {subTab === "pending" && (
            <Link href="/friends">
              <Button size="sm" variant="outline" className="text-xs">
                Ver Meus Amigos
              </Button>
            </Link>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {recommendations.map((rec) => {
            const isSent = subTab === "sent";
            const peer = isSent ? rec.recipient : rec.sender;
            const isSaved = !isSent && isRecommendationInList(rec, myItems);
            const year = rec.media_release_date
              ? rec.media_release_date.substring(0, 4)
              : null;
            const isProcessing = processingId === rec.id;
            const scoreKey = buildMatchScoreKey(rec.media_type, rec.tmdb_id);
            const hasStateScore = Object.prototype.hasOwnProperty.call(
              scoresByKey,
              scoreKey
            );
            const cachedFallbackScore = !isSent
              ? getCachedMatchScore(rec.media_type, rec.tmdb_id)
              : null;
            const hasResolvedScore = hasStateScore || cachedFallbackScore !== undefined;
            const scoreData = !isSent
              ? hasStateScore
                ? scoresByKey[scoreKey]
                : (cachedFallbackScore ?? null)
              : null;
            const roundedScore = getRoundedMatchPercent(scoreData);
            const hasBreakdown =
              Boolean(scoreData?.breakdown) ||
              (!isSent && hasCachedBreakdownHint(rec.media_type, rec.tmdb_id));
            const isOpeningBreakdown = loadingBreakdownKey === scoreKey;
            const primaryTag = scoreData?.match_tags?.[0] ?? null;

            return (
              <div
                key={rec.id}
                className="group relative flex flex-col justify-between bg-zinc-900/60 border border-zinc-800 hover:border-zinc-700 rounded-2xl p-4 transition-all duration-200 overflow-hidden"
              >
                <div>
                  {/* Cabeçalho do Card: Quem indicou / Para quem foi indicado */}
                  <div className="flex items-center justify-between gap-2 mb-3 pb-3 border-b border-zinc-800/60">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="w-7 h-7 rounded-full bg-primary/20 border border-primary/30 flex items-center justify-center text-xs font-bold text-primary shrink-0 uppercase">
                        {peer.name.charAt(0)}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-white truncate">
                          {isSent ? `Para ${peer.name}` : peer.name}
                        </p>
                        {peer.username && (
                          <p className="text-[10px] text-zinc-400 truncate">
                            @{peer.username}
                          </p>
                        )}
                      </div>
                    </div>
                    <span className="text-[10px] text-zinc-500 shrink-0">
                      {formatRelativeTime(rec.created_at)}
                    </span>
                  </div>

                  {/* Informações da Mídia */}
                  <div className="flex gap-3">
                    <Link
                      href={`/${rec.media_type}/${rec.tmdb_id}`}
                      className="shrink-0 w-16 h-24 rounded-lg overflow-hidden bg-zinc-800 block hover:opacity-90 transition-opacity"
                    >
                      <PosterImage
                        src={rec.media_poster_path}
                        alt={rec.media_title}
                        tmdbSize="w185"
                        className="w-full h-full object-cover"
                      />
                    </Link>

                    <div className="flex-1 min-w-0">
                      <Link
                        href={`/${rec.media_type}/${rec.tmdb_id}`}
                        className="text-sm font-semibold text-white hover:text-primary transition-colors line-clamp-2"
                      >
                        {rec.media_title}
                      </Link>

                      <div className="flex items-center gap-2 mt-1 text-xs text-zinc-400">
                        <span className="flex items-center gap-1 font-medium text-zinc-300">
                          {rec.media_type === "movie" ? (
                            <Film className="w-3 h-3 text-primary" />
                          ) : (
                            <Tv className="w-3 h-3 text-primary" />
                          )}
                          {rec.media_type === "movie" ? "Filme" : "Série"}
                        </span>
                        {year && <span>• {year}</span>}
                        {typeof rec.media_vote_average === "number" &&
                          rec.media_vote_average > 0 && (
                            <span className="flex items-center gap-1 text-amber-400 font-medium">
                              • <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                              {(rec.media_vote_average / 2).toFixed(1)}
                            </span>
                          )}
                      </div>

                      {/* Nível de Compatibilidade para Indicações Recebidas */}
                      {!isSent && (
                        <>
                          {!hasResolvedScore && isLoadingScores ? (
                            <div
                              className="mt-2.5 h-[42px] w-full rounded-xl bg-zinc-800/40 border border-zinc-800/80 animate-pulse"
                              aria-hidden="true"
                            />
                          ) : roundedScore !== null && scoreData ? (
                            <div className="mt-2.5">
                              {hasBreakdown ? (
                                <button
                                  type="button"
                                  disabled={isOpeningBreakdown}
                                  onClick={() => void handleOpenBreakdown(rec, scoreData)}
                                  className="group/match w-full rounded-xl bg-primary/10 hover:bg-primary/15 border border-primary/25 hover:border-primary/45 px-2.5 py-1.5 text-left transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-75"
                                  title="Ver Raio-X da Compatibilidade"
                                  aria-label={`Ver análise detalhada de ${roundedScore}% de compatibilidade para ${rec.media_title}`}
                                >
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-primary tabular-nums">
                                      <Activity className="w-3.5 h-3.5 shrink-0" />
                                      <span>{roundedScore}% de Compatibilidade</span>
                                    </span>
                                    <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-primary/80 group-hover/match:text-primary shrink-0">
                                      <span className="hidden sm:inline">Raio-X</span>
                                      {isOpeningBreakdown ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <ChevronRight className="w-3.5 h-3.5 transition-transform duration-200 group-hover/match:translate-x-0.5" />
                                      )}
                                    </span>
                                  </div>
                                  <div className="mt-1.5 h-1 w-full rounded-full bg-primary/15 overflow-hidden">
                                    <div
                                      className="h-full rounded-full bg-primary transition-all duration-500 ease-out"
                                      style={{ width: `${roundedScore}%` }}
                                    />
                                  </div>
                                  {primaryTag && (
                                    <p className="mt-1.5 text-[11px] text-zinc-300 font-medium truncate">
                                      {primaryTag}
                                    </p>
                                  )}
                                </button>
                              ) : (
                                <div className="w-full rounded-xl bg-primary/10 border border-primary/20 px-2.5 py-1.5 text-left">
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-primary tabular-nums">
                                      <Activity className="w-3.5 h-3.5 shrink-0" />
                                      <span>{roundedScore}% de Compatibilidade</span>
                                    </span>
                                  </div>
                                  <div className="mt-1.5 h-1 w-full rounded-full bg-primary/15 overflow-hidden">
                                    <div
                                      className="h-full rounded-full bg-primary transition-all duration-500 ease-out"
                                      style={{ width: `${roundedScore}%` }}
                                    />
                                  </div>
                                  {primaryTag && (
                                    <p className="mt-1.5 text-[11px] text-zinc-300 font-medium truncate">
                                      {primaryTag}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          ) : null}
                        </>
                      )}

                      {/* Status no Histórico / Enviadas */}
                      {subTab === "history" && (
                        <div className="mt-2">
                          {rec.status === "accepted" || isSaved ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                              <CheckCircle2 className="w-3 h-3" /> Adicionado à lista
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400 border border-zinc-700">
                              <EyeOff className="w-3 h-3" /> Dispensado
                            </span>
                          )}
                        </div>
                      )}

                      {subTab === "sent" && (
                        <div className="mt-2">{renderSentStatusBadge(rec)}</div>
                      )}
                    </div>
                  </div>

                  {/* Recado do Amigo / Seu recado (se houver) */}
                  {rec.message && (
                    <div className="mt-3 p-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800 text-xs text-zinc-300 flex items-start gap-2">
                      <Quote className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5 rotate-180" />
                      <p className="italic leading-relaxed break-words">{rec.message}</p>
                    </div>
                  )}
                </div>

                {/* Ações para Pendentes */}
                {subTab === "pending" && (
                  <div className="mt-4 pt-3 border-t border-zinc-800/60 flex items-center justify-between gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => handleDismiss(rec)}
                      disabled={isProcessing}
                      className="text-xs text-zinc-400 hover:text-red-400 hover:bg-red-500/10 h-8 px-2.5"
                    >
                      <X className="w-3.5 h-3.5 mr-1" />
                      Dispensar
                    </Button>

                    <Button
                      size="sm"
                      onClick={() => handleQuickAdd(rec)}
                      disabled={isProcessing}
                      className={cn(
                        "text-xs font-medium h-8 px-3 rounded-lg flex items-center gap-1.5",
                        isSaved
                          ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/30"
                          : "bg-primary text-primary-foreground hover:bg-primary/90"
                      )}
                    >
                      {isProcessing ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : isSaved ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Na sua lista
                        </>
                      ) : (
                        <>
                          <Plus className="w-3.5 h-3.5" />
                          Adicionar à Lista
                        </>
                      )}
                    </Button>
                  </div>
                )}

                {/* Ações para Histórico: Voltar atrás em dispensados + Remover do histórico */}
                {subTab === "history" && (
                  <div
                    className={cn(
                      "mt-4 pt-3 border-t border-zinc-800/60 flex items-center gap-2",
                      rec.status === "dismissed" && !isSaved
                        ? "justify-between"
                        : "justify-end"
                    )}
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => handleRemoveHistoryItem(rec)}
                      disabled={isProcessing || isClearingDismissed}
                      className="text-xs text-zinc-400 hover:text-red-400 hover:bg-red-500/10 h-8 px-2.5"
                    >
                      {isProcessing && processingAction === "remove" ? (
                        <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                      )}
                      Remover
                    </Button>

                    {rec.status === "dismissed" && !isSaved && (
                      <Button
                        size="sm"
                        onClick={() => handleRestoreDismissed(rec)}
                        disabled={isProcessing || isClearingDismissed}
                        className="text-xs font-medium h-8 px-3 rounded-lg flex items-center gap-1.5 bg-primary text-primary-foreground hover:bg-primary/90"
                      >
                        {isProcessing && processingAction === "restore" ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <>
                            <Plus className="w-3.5 h-3.5" />
                            Adicionar à Lista
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                )}

                {/* Ação para Enviadas Pendentes: Cancelar */}
                {subTab === "sent" && rec.status === "pending" && (
                  <div className="mt-4 pt-3 border-t border-zinc-800/60 flex items-center justify-end">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => handleCancelSent(rec)}
                      disabled={isProcessing}
                      className="text-xs text-zinc-400 hover:text-red-400 hover:bg-red-500/10 h-8 px-2.5"
                    >
                      {isProcessing ? (
                        <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                      )}
                      Cancelar indicação
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {activeBreakdown && (
        <MatchBreakdownSheet
          open={Boolean(activeBreakdown)}
          onOpenChange={(open) => {
            if (!open) setActiveBreakdown(null);
          }}
          tmdbId={activeBreakdown.tmdbId}
          mediaType={activeBreakdown.mediaType}
          breakdown={activeBreakdown.breakdown}
          title={activeBreakdown.title}
          backdropPath={activeBreakdown.backdropPath}
        />
      )}
    </div>
  );
}
