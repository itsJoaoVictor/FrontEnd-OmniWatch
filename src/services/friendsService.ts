import { api } from '@/lib/axios';
import { useUserStore } from '@/store/useUserStore';
import {
  FriendUser,
  FriendRequestsResponse,
  UserSearchResult,
  FriendFeedResponse,
  FriendEligibilityItem,
  SendRecommendationPayload,
  FriendRecommendationItem,
} from '@/types/friends';

export type FriendRecommendationsTabKey = 'pending' | 'history' | 'sent';

const RECS_TAB_STORAGE_PREFIX = 'omniwatch:friend-recs-tab:v1:';
let hydratedRecsUserScope = '';
const recsTabMemoryCache = new Map<FriendRecommendationsTabKey, FriendRecommendationItem[]>();

function ensureRecsTabScope(): string {
  const scope = useUserStore.getState().user?.id || 'default';
  if (hydratedRecsUserScope !== scope) {
    recsTabMemoryCache.clear();
    hydratedRecsUserScope = scope;
  }
  return scope;
}

export const friendsService = {
  async getFriends(): Promise<FriendUser[]> {
    const res = await api.get<FriendUser[]>('/api/friends');
    return res.data;
  },

  async getRequests(): Promise<FriendRequestsResponse> {
    const res = await api.get<FriendRequestsResponse>('/api/friends/requests');
    return res.data;
  },

  async getPendingCount(): Promise<number> {
    const res = await api.get<{ count: number }>('/api/friends/pending-count');
    return res.data.count;
  },

  async searchUsers(q: string, signal?: AbortSignal): Promise<UserSearchResult[]> {
    const res = await api.get<UserSearchResult[]>('/api/friends/search', {
      params: { q },
      signal,
    });
    return res.data;
  },

  async sendFriendRequest(params: { username?: string; addressee_id?: string }): Promise<any> {
    const res = await api.post('/api/friends/requests', params);
    return res.data;
  },

  async acceptFriendRequest(friendshipId: string): Promise<any> {
    const res = await api.post(`/api/friends/requests/${friendshipId}/accept`);
    return res.data;
  },

  async rejectFriendRequest(friendshipId: string): Promise<any> {
    const res = await api.post(`/api/friends/requests/${friendshipId}/reject`);
    return res.data;
  },

  async cancelFriendRequest(friendshipId: string): Promise<any> {
    const res = await api.delete(`/api/friends/requests/${friendshipId}`);
    return res.data;
  },

  async removeFriend(friendshipId: string): Promise<any> {
    const res = await api.delete(`/api/friends/${friendshipId}`);
    return res.data;
  },

  async getFeed(
    page: number = 1,
    limit: number = 20,
    mediaType?: 'all' | 'movie' | 'tv',
    cursor?: string | null,
    friend?: string | null
  ): Promise<FriendFeedResponse> {
    const params: Record<string, any> = { page, limit };
    if (mediaType && mediaType !== 'all') {
      params.media_type = mediaType;
    }
    if (cursor) {
      params.cursor = cursor;
    }
    if (friend) {
      params.friend = friend;
    }
    const res = await api.get<FriendFeedResponse>('/api/friends/feed', { params });
    return res.data;
  },

  async getRecommendationEligibility(
    tmdbId: number,
    mediaType: 'movie' | 'tv'
  ): Promise<FriendEligibilityItem[]> {
    const res = await api.get<FriendEligibilityItem[]>('/api/friends/recommendations/eligibility', {
      params: { tmdb_id: tmdbId, media_type: mediaType },
    });
    return res.data;
  },

  async sendRecommendation(
    payload: SendRecommendationPayload
  ): Promise<FriendRecommendationItem[]> {
    const res = await api.post<FriendRecommendationItem[]>('/api/friends/recommendations', payload);
    return res.data;
  },

  async getReceivedRecommendations(
    status: 'pending' | 'history' = 'pending',
    limit: number = 50,
    offset: number = 0
  ): Promise<FriendRecommendationItem[]> {
    const res = await api.get<FriendRecommendationItem[]>('/api/friends/recommendations/received', {
      params: { status, limit, offset },
    });
    return res.data;
  },

  async getSentRecommendations(
    status: 'all' | 'pending' | 'accepted' | 'dismissed' = 'all',
    limit: number = 50,
    offset: number = 0
  ): Promise<FriendRecommendationItem[]> {
    const res = await api.get<FriendRecommendationItem[]>('/api/friends/recommendations/sent', {
      params: { status, limit, offset },
    });
    return res.data;
  },

  async updateRecommendationStatus(
    recommendationId: string,
    status: 'accepted' | 'dismissed'
  ): Promise<FriendRecommendationItem> {
    const res = await api.patch<FriendRecommendationItem>(
      `/api/friends/recommendations/${recommendationId}/status`,
      { status }
    );
    return res.data;
  },

  async cancelSentRecommendation(
    recommendationId: string
  ): Promise<{ message: string; id: string }> {
    const res = await api.delete<{ message: string; id: string }>(
      `/api/friends/recommendations/${recommendationId}`
    );
    return res.data;
  },

  async removeReceivedRecommendation(
    recommendationId: string
  ): Promise<{ message: string; id: string }> {
    const res = await api.delete<{ message: string; id: string }>(
      `/api/friends/recommendations/received/${recommendationId}`
    );
    return res.data;
  },

  async clearDismissedReceivedRecommendations(): Promise<{
    message: string;
    archived_count: number;
  }> {
    const res = await api.delete<{ message: string; archived_count: number }>(
      '/api/friends/recommendations/received/dismissed'
    );
    return res.data;
  },

  getCachedRecommendationsTab(
    tab: FriendRecommendationsTabKey
  ): FriendRecommendationItem[] | undefined {
    const scope = ensureRecsTabScope();
    if (recsTabMemoryCache.has(tab)) {
      return recsTabMemoryCache.get(tab);
    }
    if (typeof window === 'undefined') return undefined;

    try {
      const raw = window.localStorage.getItem(`${RECS_TAB_STORAGE_PREFIX}${scope}:${tab}`);
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as FriendRecommendationItem[];
      if (Array.isArray(parsed)) {
        recsTabMemoryCache.set(tab, parsed);
        return parsed;
      }
    } catch {
      // Ignora falhas de leitura do localStorage
    }
    return undefined;
  },

  setCachedRecommendationsTab(
    tab: FriendRecommendationsTabKey,
    items: FriendRecommendationItem[]
  ): void {
    const scope = ensureRecsTabScope();
    recsTabMemoryCache.set(tab, items);
    if (typeof window === 'undefined') return;

    try {
      window.localStorage.setItem(
        `${RECS_TAB_STORAGE_PREFIX}${scope}:${tab}`,
        JSON.stringify(items.slice(0, 50))
      );
    } catch {
      // Ignora caso quota do localStorage esteja cheia
    }
  },
};
