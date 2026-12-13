import axios, { type AxiosInstance, type AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { toast } from 'vue-sonner'
import type { SendAccountOption } from '@/lib/sendAccounts'

// Get base path from server-injected config or fallback
const basePath = ((window as any).__BASE_PATH__ ?? '').replace(/\/$/, '')
const API_BASE_URL = import.meta.env.VITE_API_URL || `${basePath}/api`

export const api: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json'
  }
})

// Helper to read a cookie by name
function getCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'))
  return match ? decodeURIComponent(match[1]) : null
}

/**
 * Build standard headers for native fetch() calls.
 * Includes X-Organization-ID (for org switching) and optionally X-CSRF-Token (for mutating requests).
 */
export function getRequestHeaders(opts?: { csrf?: boolean }): Record<string, string> {
  const headers: Record<string, string> = {}
  const selectedOrgId = localStorage.getItem('selected_organization_id')
  if (selectedOrgId) {
    headers['X-Organization-ID'] = selectedOrgId
  }
  if (opts?.csrf) {
    const csrfToken = getCookie('whm_csrf')
    if (csrfToken) {
      headers['X-CSRF-Token'] = csrfToken
    }
  }
  return headers
}

// Request interceptor to add CSRF token and organization header
api.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    // Add CSRF token on mutating requests (cookie-based auth sends cookies automatically)
    const method = (config.method || '').toUpperCase()
    if (method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH') {
      const csrfToken = getCookie('whm_csrf')
      if (csrfToken) {
        config.headers['X-CSRF-Token'] = csrfToken
      }
    }
    // Add organization override header for org switching
    const selectedOrgId = localStorage.getItem('selected_organization_id')
    if (selectedOrgId) {
      config.headers['X-Organization-ID'] = selectedOrgId
    }
    return config
  },
  (error: AxiosError) => {
    return Promise.reject(error)
  }
)

// Token refresh mutex — ensures only one refresh runs at a time.
// Without this, multiple concurrent 401s each trigger a refresh, but the
// single-use refresh token (JTI deleted from Redis) causes all but the first
// to fail, which clears auth and logs the user out.
let isRefreshing = false
let refreshSubscribers: Array<(success: boolean) => void> = []

function onRefreshComplete(success: boolean) {
  refreshSubscribers.forEach(cb => cb(success))
  refreshSubscribers = []
}

// refreshAccessToken posts to /auth/refresh. The refresh token is single-use
// with rotation, so two tabs refreshing at once would have the loser's token
// rejected as "revoked" and get logged out. The Web Locks API serializes the
// refresh across all same-origin tabs: each tab refreshes in turn using the
// cookie rotated by the previous holder, so every refresh succeeds instead of
// racing. The in-tab `isRefreshing` mutex still dedupes concurrent 401s within
// a single tab. Falls back to a plain request where Web Locks is unavailable
// (older browsers / insecure contexts).
async function refreshAccessToken(): Promise<void> {
  const doRefresh = () =>
    axios.post(`${API_BASE_URL}/auth/refresh`, {}, { withCredentials: true })

  if (navigator.locks?.request) {
    await navigator.locks.request('whm-token-refresh', async () => {
      await doRefresh()
    })
  } else {
    await doRefresh()
  }
}

/**
 * Endpoints whose 401 must NOT trigger the refresh-then-redirect logic:
 * only the credential-issuing / public auth endpoints, where refreshing
 * would recurse (refresh), resurrect a session being ended (logout), or
 * bounce an unauthenticated visitor off the login/register page.
 *
 * Authenticated auth endpoints such as /auth/ws-token and /auth/switch-org
 * are deliberately NOT exempt: their 401 means the access token expired, so
 * they go through the same single-flight refresh (and, if that fails, the
 * clear-session + redirect-to-login path) as any other endpoint. Exempting
 * ws-token let an expired-session tab retry it forever without ever being
 * sent to /login (13 Dec 2026 CRM outage).
 */
const AUTH_REFRESH_EXEMPT_PATHS = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
])

export function isAuthRefreshExempt(url?: string | null): boolean {
  if (!url) return false
  const path = url.split(/[?#]/)[0]
  return AUTH_REFRESH_EXEMPT_PATHS.has(path) || path.startsWith('/auth/sso/')
}

// Response interceptor for error handling
api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean }

    // Handle 401 errors - try to refresh token (but not for exempt endpoints)
    if (error.response?.status === 401 && !originalRequest._retry && !isAuthRefreshExempt(originalRequest?.url)) {
      originalRequest._retry = true

      // If a refresh is already in flight, queue this request to wait for it
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          refreshSubscribers.push((success: boolean) => {
            if (success) {
              resolve(api(originalRequest))
            } else {
              reject(error)
            }
          })
        })
      }

      isRefreshing = true

      try {
        // Browser sends whm_refresh cookie automatically via withCredentials.
        // Serialized across tabs via Web Locks to avoid single-use-token races.
        await refreshAccessToken()

        // Cookies are updated by the server response — notify waiting requests
        onRefreshComplete(true)
        isRefreshing = false

        // Retry the original request
        return api(originalRequest)
      } catch {
        // Refresh failed (token expired/invalid, e.g. after a server restart)
        // — notify waiting requests, clear the local session, tell the user,
        // and redirect to login once. Guard against multiple concurrent 401s
        // each triggering a redirect/toast, which would flood the console.
        onRefreshComplete(false)
        isRefreshing = false

        localStorage.removeItem('user')
        localStorage.removeItem('auth_token')
        localStorage.removeItem('refresh_token')
        // Clear the CSRF cookie we can reach (HttpOnly access/refresh cookies
        // are cleared by /auth/logout server-side; on a hard expiry they simply
        // expire). Removing whm_csrf avoids the next login attempt inheriting a
        // mismatched token.
        document.cookie = 'whm_csrf=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; SameSite=Lax'

        // Tell the user why they are being sent to the login page. Locale-aware
        // so the message matches the active UI language.
        if (!window.location.pathname.endsWith('/login')) {
          const isAr = document.documentElement.lang === 'ar'
          toast.error(isAr ? 'انتهت جلستك. يرجى تسجيل الدخول من جديد.' : 'Your session has expired. Please log in again.')
        }

        // Redirect once, even if many requests fail simultaneously.
        if (!window.location.pathname.endsWith('/login')) {
          const redirect = encodeURIComponent(window.location.pathname + window.location.search)
          window.location.href = basePath + `/login?redirect=${redirect}`
        }
      }
    }

    return Promise.reject(error)
  }
)

// API service methods
export const authService = {
  getWSToken: () => api.get('/auth/ws-token'),
}

export const usersService = {
  list: (params?: { search?: string; page?: number; limit?: number; role_id?: string; online_only?: boolean }) =>
    api.get('/users', { params }),
  get: (id: string) => api.get(`/users/${id}`),
  create: (data: { email: string; password: string; full_name: string; role_id?: string; whatsapp_account_ids?: string[] }) =>
    api.post('/users', data),
  update: (id: string, data: { email?: string; password?: string; full_name?: string; role_id?: string; is_active?: boolean; whatsapp_account_ids?: string[] }) =>
    api.put(`/users/${id}`, data),
  delete: (id: string) => api.delete(`/users/${id}`),
  me: () => api.get('/me'),
  // Partial: only the fields sent are changed server-side.
  updateSettings: (data: { email_notifications?: boolean; new_message_alerts?: boolean; campaign_updates?: boolean; show_internal_tab?: boolean; album_grouping?: 'all' | 'by_type' }) =>
    api.put('/me/settings', data),
  changePassword: (data: { current_password: string; new_password: string }) =>
    api.put('/me/password', data),
  updateAvailability: (isAvailable: boolean) =>
    api.put('/me/availability', { is_available: isAvailable }),
  listMyOrganizations: () => api.get('/me/organizations'),
}

export const apiKeysService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ api_keys: any[]; total?: number }>('/api-keys', { params }),
  get: (id: string) => api.get(`/api-keys/${id}`),
  create: (data: { name: string; expires_at?: string }) =>
    api.post('/api-keys', data),
  update: (id: string, data: { is_active?: boolean }) =>
    api.put(`/api-keys/${id}`, data),
  delete: (id: string) => api.delete(`/api-keys/${id}`)
}

export const accountsService = {
  list: () => api.get('/accounts')
}

// Conversation-state filter for GET /contacts: pending = unassigned and not
// closed, internal = the Private tab's conversations.
export type ContactChatStatusFilter = 'closed' | 'pending' | 'internal'

// One row of GET /contacts/transfer-targets.
export interface TransferTarget {
  id: string
  full_name: string
  role_name: string
  is_available: boolean
}

export const contactsService = {
  // `accounts` (comma-separated account names) lists conversations on any of
  // those accounts; `account` is the strict owning-account match.
  list: (params?: { search?: string; page?: number; limit?: number; tags?: string; account?: string; accounts?: string; exclude_groups?: boolean; has_messages?: boolean; assigned?: 'me' | 'any'; exclude_internal?: boolean; exclude_closed?: boolean; sort?: string; sort_dir?: 'asc' | 'desc'; chat_status?: ContactChatStatusFilter }) =>
    api.get('/contacts', { params }),
  get: (id: string) => api.get(`/contacts/${id}`),
  create: (data: any) => api.post('/contacts', data),
  update: (id: string, data: any) => api.put(`/contacts/${id}`, data),
  delete: (id: string) => api.delete(`/contacts/${id}`),
  assign: (id: string, userId: string | null) =>
    api.put(`/contacts/${id}/assign`, { user_id: userId }),
  // Agent-initiated transfer: the current assignee hands the conversation to
  // a colleague who shares one of their WhatsApp accounts.
  transferTargets: () => api.get('/contacts/transfer-targets'),
  transfer: (id: string, userId: string) =>
    api.put(`/contacts/${id}/transfer`, { user_id: userId }),
  updateTags: (id: string, tags: string[]) =>
    api.put(`/contacts/${id}/tags`, { tags }),
  markRead: (id: string) => api.post(`/contacts/${encodeURIComponent(id)}/mark-read`),
  // One entry per pair of org accounts that messaged each other (both
  // per-account copies merged) — drives the sidebar's Internal tab.
  listInternalConversations: () => api.get('/contacts/internal-conversations'),
  // Move a conversation into (or out of) the Private tab by hand.
  setInternal: (id: string, internal: boolean) =>
    api.put(`/contacts/${encodeURIComponent(id)}/internal`, { internal }),
  // Fetches the contact's current WhatsApp profile picture on demand and
  // returns the freshly-cached avatar_url. Used as a lazy refresh for chats
  // that were created before a GOWA contact sync (no avatar_url yet).
  refreshAvatar: (id: string) => api.get<{ avatar_url: string }>(`/contacts/${id}/avatar`)
}

// Generic Import/Export Service
export interface ExportColumn {
  key: string
  label: string
}

export interface ExportConfig {
  table: string
  columns: ExportColumn[]
  default_columns: string[]
}

export interface ImportConfig {
  table: string
  required_columns: ExportColumn[]
  optional_columns: ExportColumn[]
  unique_column: string
}

export interface ImportResult {
  created: number
  updated: number
  skipped: number
  errors: number
  messages: string[]
}

export const dataService = {
  // Get export configuration for a table
  getExportConfig: (table: string) => api.get<ExportConfig>(`/export/${table}/config`),

  // Get import configuration for a table
  getImportConfig: (table: string) => api.get<ImportConfig>(`/import/${table}/config`),

  // Export data - returns CSV blob
  exportData: async (table: string, columns?: string[], filters?: Record<string, string>) => {
    const response = await api.post('/export', { table, columns, filters }, {
      responseType: 'blob'
    })
    return response
  },

  // Import data from CSV file
  importData: (table: string, file: File, updateOnDuplicate?: boolean, columnMapping?: Record<string, string>) => {
    const formData = new FormData()
    formData.append('file', file)
    formData.append('table', table)
    if (updateOnDuplicate) {
      formData.append('update_on_duplicate', 'true')
    }
    if (columnMapping) {
      formData.append('column_mapping', JSON.stringify(columnMapping))
    }
    return api.post<ImportResult>('/import', formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })
  }
}

export const messagesService = {
  list: (contactId: string, params?: { page?: number; limit?: number; before_id?: string; account?: string }) =>
    api.get(`/contacts/${contactId}/messages`, { params, validateStatus: (s) => s < 500 }),
  send: (
    contactId: string,
    data: {
      type: string
      content: any
      reply_to_message_id?: string
      whatsapp_account?: string
      // Interactive payload. Mirrors backend InteractiveContent.
      interactive?: {
        type: 'button' | 'cta_url' | 'list'
        body: string
        buttons?: Array<{ id: string; title: string }>
        button_text?: string
        url?: string
        header?: string
      }
    },
  ) => api.post(`/contacts/${contactId}/messages`, data),
  sendTemplate: (contactId: string, data: { template_name: string; template_params?: Record<string, string>; header_params?: Record<string, string>; button_params?: Record<string, string>; account_name?: string }, headerFile?: File) => {
    if (headerFile) {
      const formData = new FormData()
      formData.append('contact_id', contactId)
      formData.append('template_name', data.template_name)
      if (data.template_params) {
        formData.append('template_params', JSON.stringify(data.template_params))
      }
      if (data.header_params) {
        formData.append('header_params', JSON.stringify(data.header_params))
      }
      if (data.button_params) {
        formData.append('button_params', JSON.stringify(data.button_params))
      }
      if (data.account_name) {
        formData.append('account_name', data.account_name)
      }
      formData.append('header_file', headerFile)
      return api.post('/messages/template', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      })
    }
    return api.post('/messages/template', { contact_id: contactId, ...data })
  },
  sendReaction: (contactId: string, messageId: string, emoji: string) =>
    api.post(`/contacts/${contactId}/messages/${messageId}/reaction`, { emoji }),
  // GOWA-only: forwards a typing ("composing") indicator to the recipient.
  // action is "start" or "stop". The backend 400s for non-GOWA accounts; the
  // caller suppresses the resulting toast since typing is non-critical noise.
  sendTyping: (contactId: string, action: 'start' | 'stop') =>
    api.post(`/contacts/${contactId}/typing`, { action }),
  // GOWA-only: unsends a message for everyone in the chat (delete-for-everyone).
  revokeMessage: (contactId: string, messageId: string) =>
    api.post(`/contacts/${contactId}/messages/${messageId}/revoke`),
  // The conversation's accounts with the server's decision on whether the
  // current user may send from each (send-account policy).
  sendAccounts: (contactId: string) =>
    api.get<{ data: { accounts: SendAccountOption[] } }>(`/contacts/${contactId}/send-accounts`)
}

/**
 * Status (WhatsApp story) posting.
 *
 * Status posts are NOT conversations — they are addressed to the well-known
 * status@broadcast JID via a dedicated backend path (POST /status/send) that
 * forwards to GOWA without creating a Contact or persisting a Message. The
 * frontend keeps a session-only log of what the user posted.
 */
export const statusService = {
  // Post a text status. Returns { message_id, status }.
  sendText: (data: { message: string; whatsapp_account?: string }) =>
    api.post<{ message_id: string; status: string }>('/status/send', { type: 'text', ...data }),
  // Post an image or video status via multipart upload.
  sendMedia: (data: { file: File; type: 'image' | 'video'; caption?: string; whatsapp_account?: string }) => {
    const formData = new FormData()
    formData.append('type', data.type)
    formData.append('file', data.file)
    if (data.caption) {
      formData.append('caption', data.caption)
    }
    if (data.whatsapp_account) {
      formData.append('whatsapp_account', data.whatsapp_account)
    }
    return api.post<{ message_id: string; status: string }>('/status/send', formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })
  }
}

export interface Template {
  id: string
  name: string
  display_name?: string
  language: string
  category: string
  whatsapp_account: string
  header_type?: string
  header_content?: string
  body_content: string
  footer_content?: string
  buttons?: any[]
  sample_values?: any[]
  add_security_recommendation?: boolean
  code_expiration_minutes?: number
  created_by_name?: string
  updated_by_name?: string
  created_at: string
  updated_at: string
}

export const templatesService = {
  list: (params?: { category?: string; account?: string; search?: string; page?: number; limit?: number }) =>
    api.get<{ templates: Template[]; total?: number; page?: number; limit?: number }>('/templates', { params }),
  get: (id: string) => api.get(`/templates/${id}`),
  create: (data: Partial<Template>) => api.post('/templates', data),
  update: (id: string, data: Partial<Template>) => api.put(`/templates/${id}`, data),
  delete: (id: string) => api.delete(`/templates/${id}`)
}

export const campaignsService = {
  list: (params?: { status?: string; from?: string; to?: string; search?: string; page?: number; limit?: number }) =>
    api.get('/campaigns', { params }),
  get: (id: string) => api.get(`/campaigns/${id}`),
  create: (data: any) => api.post('/campaigns', data),
  update: (id: string, data: any) => api.put(`/campaigns/${id}`, data),
  delete: (id: string) => api.delete(`/campaigns/${id}`),
  start: (id: string) => api.post(`/campaigns/${id}/start`),
  pause: (id: string) => api.post(`/campaigns/${id}/pause`),
  cancel: (id: string) => api.post(`/campaigns/${id}/cancel`),
  retryFailed: (id: string) => api.post(`/campaigns/${id}/retry-failed`),
  // Recipients
  getRecipients: (id: string, params?: { page?: number; limit?: number }) =>
    api.get(`/campaigns/${id}/recipients`, { params }),
  addRecipients: (id: string, recipients: Array<{ phone_number: string; recipient_name?: string; template_params?: Record<string, any> }>) =>
    api.post(`/campaigns/${id}/recipients/import`, { recipients }),
  deleteRecipient: (campaignId: string, recipientId: string) =>
    api.delete(`/campaigns/${campaignId}/recipients/${recipientId}`),
  // Media
  uploadMedia: (campaignId: string, file: File) => {
    const formData = new FormData()
    formData.append('file', file)
    return api.post(`/campaigns/${campaignId}/media`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })
  },
  getMedia: (campaignId: string) =>
    api.get(`/campaigns/${campaignId}/media`, { responseType: 'arraybuffer' })
}

interface CannedResponseButton {
  id: string
  title: string
  type?: 'reply' | 'url' | 'phone'
  url?: string
  phone_number?: string
}

export type ButtonConfig = CannedResponseButton

export interface CannedResponse {
  id: string
  name: string
  shortcut: string
  content: string
  category: string
  is_active: boolean
  usage_count: number
  buttons?: CannedResponseButton[]
  created_at: string
  updated_at: string
}

interface CannedResponseUpsertPayload {
  name?: string
  shortcut?: string
  content?: string
  category?: string
  is_active?: boolean
  buttons?: CannedResponseButton[]
}

export const cannedResponsesService = {
  list: (params?: { category?: string; search?: string; active_only?: string; page?: number; limit?: number }) =>
    api.get<{ canned_responses: CannedResponse[]; total?: number }>('/canned-responses', { params }),
  get: (id: string) => api.get<CannedResponse>(`/canned-responses/${id}`),
  create: (data: CannedResponseUpsertPayload & { name: string; content: string }) =>
    api.post('/canned-responses', data),
  update: (id: string, data: CannedResponseUpsertPayload) =>
    api.put(`/canned-responses/${id}`, data),
  delete: (id: string) => api.delete(`/canned-responses/${id}`),
  use: (id: string) => api.post(`/canned-responses/${id}/use`)
}

export const agentAnalyticsService = {
  getSummary: (params?: { from?: string; to?: string; agent_id?: string }) =>
    api.get('/analytics/agents', { params })
}

// Dashboard Widgets (customizable analytics)
export interface DashboardWidget {
  id: string
  name: string
  description: string
  data_source: string
  metric: string
  field: string
  filters: Array<{ field: string; operator: string; value: string }>
  display_type: string
  chart_type: string
  group_by_field: string
  show_change: boolean
  color: string
  size: string
  display_order: number
  grid_x: number
  grid_y: number
  grid_w: number
  grid_h: number
  config: Record<string, any>
  is_shared: boolean
  is_default: boolean
  is_owner: boolean
  created_by: string
  created_at: string
  updated_at: string
}

export interface WidgetData {
  widget_id: string
  value: number
  change: number
  prev_value: number
  // Valid-only sent/received split of the messages count headline
  // (Decision 2). Present only for messages + count widgets.
  sent_count?: number
  received_count?: number
  chart_data: Array<{ label: string; value: number }>
  data_points: Array<{ label: string; value: number; color?: string }>
  grouped_series?: {
    labels: string[]
    datasets: Array<{ label: string; data: number[] }>
  }
  table_rows?: Array<{
    id: string
    label: string
    sub_label: string
    status: string
    direction?: string
    created_at: string
  }>
}

interface DataSourceInfo {
  name: string
  label: string
  fields: string[]
}

export interface LayoutItem {
  id: string
  grid_x: number
  grid_y: number
  grid_w: number
  grid_h: number
}

export const widgetsService = {
  list: () => api.get<{ widgets: DashboardWidget[] }>('/widgets'),
  create: (data: {
    name: string
    description?: string
    data_source: string
    metric: string
    field?: string
    filters?: Array<{ field: string; operator: string; value: string }>
    display_type?: string
    chart_type?: string
    group_by_field?: string
    show_change?: boolean
    color?: string
    size?: string
    config?: Record<string, any>
    is_shared?: boolean
  }) => api.post<DashboardWidget>('/widgets', data),
  update: (id: string, data: Partial<{
    name: string
    description: string
    data_source: string
    metric: string
    field: string
    filters: Array<{ field: string; operator: string; value: string }>
    display_type: string
    chart_type: string
    group_by_field: string
    show_change: boolean
    color: string
    size: string
    config: Record<string, any>
    is_shared: boolean
  }>) => api.put<DashboardWidget>(`/widgets/${id}`, data),
  delete: (id: string) => api.delete(`/widgets/${id}`),
  getAllData: (params?: { from?: string; to?: string }) =>
    api.get<{ data: Record<string, WidgetData> }>('/widgets/data', { params }),
  getDataSources: () => api.get<{
    data_sources: DataSourceInfo[]
    metrics: string[]
    display_types: string[]
    operators: Array<{ value: string; label: string }>
  }>('/widgets/data-sources'),
  saveLayout: (layout: LayoutItem[]) =>
    api.post('/widgets/layout', { layout })
}

export const organizationService = {
  getSettings: () => api.get('/org/settings'),
  updateSettings: (data: {
    mask_phone_numbers?: boolean
    timezone?: string
    date_format?: string
    name?: string
  }) => api.put('/org/settings', data)
}

export interface CloseRatingSettings {
  enabled: boolean
  window_hours: number
  prompt: string
  thanks: string
  lexicon: Record<string, number>
}

export interface CloseRatingStats {
  total: number
  pending: number
  rated: number
  expired: number
  average: number
  response_rate: number
  distribution: Record<string, number>
}

export type CloseRatingResponseStatus = 'rated' | 'pending' | 'expired'

// One rating cycle with the customer it was sent to. phone_number is masked
// when the organization masks phone numbers.
export interface CloseRatingResponse {
  id: string
  contact_id: string
  contact_name: string
  phone_number: string
  whatsapp_account: string
  status: CloseRatingResponseStatus
  rating?: number | null
  rating_source?: string
  raw_reply?: string
  rated_at?: string | null
  created_at: string
  expires_at: string
  closed_by_user_id?: string | null
  closed_by_user_name?: string
}

// Per-account chat-close rating (settings live on the WhatsApp account)
export const closeRatingService = {
  getSettings: (accountId: string) =>
    api.get<{ data: CloseRatingSettings }>(`/accounts/${accountId}/close-rating`),
  updateSettings: (accountId: string, data: CloseRatingSettings) =>
    api.put(`/accounts/${accountId}/close-rating`, data),
  getStats: (accountId: string) =>
    api.get<{ data: CloseRatingStats }>(`/accounts/${accountId}/close-rating/stats`),
  listResponses: (accountId: string, params?: { status?: CloseRatingResponseStatus; rating?: number; page?: number; limit?: number }) =>
    api.get<{ data: { responses: CloseRatingResponse[]; total: number; page: number; limit: number } }>(
      `/accounts/${accountId}/close-rating/responses`, { params })
}

export interface CallAutoRejectSettings {
  enabled: boolean
  message: string
}

// Per-account call auto-reject (settings live on the WhatsApp account)
export const callAutoRejectService = {
  getSettings: (accountId: string) =>
    api.get<{ data: CallAutoRejectSettings }>(`/accounts/${accountId}/call-auto-reject`),
  updateSettings: (accountId: string, data: CallAutoRejectSettings) =>
    api.put(`/accounts/${accountId}/call-auto-reject`, data)
}

export interface ChatResetSettings {
  enabled: boolean
  time: string
  timezone: string
}

export interface SendPacingSettings {
  messages_per_minute: number
  stored_messages_per_minute?: number
  effective_messages_per_minute?: number
  source?: 'account' | 'server' | 'unlimited'
}

// Per-account campaign send pacing (ban shield: messages/minute budget)
export const sendPacingService = {
  getSettings: (accountId: string) =>
    api.get<{ data: SendPacingSettings }>(`/accounts/${accountId}/send-pacing`),
  updateSettings: (accountId: string, data: SendPacingSettings) =>
    api.put(`/accounts/${accountId}/send-pacing`, data)
}

export interface MediaRetentionSettings {
  enabled: boolean
  retention_days: number
  effective?: boolean
}

// Per-account media retention (delete local media files older than N days)
export const mediaRetentionService = {
  getSettings: (accountId: string) =>
    api.get<{ data: MediaRetentionSettings }>(`/accounts/${accountId}/media-retention`),
  updateSettings: (accountId: string, data: MediaRetentionSettings) =>
    api.put(`/accounts/${accountId}/media-retention`, data)
}

export interface BusinessHoursSettings {
  enabled: boolean
  start_time: string
  end_time: string
  days: number[]
  utc_offset_min: number
  away_message: string
}

// Per-account business hours + outside-hours auto-reply
export const businessHoursService = {
  getSettings: (accountId: string) =>
    api.get<{ data: BusinessHoursSettings }>(`/accounts/${accountId}/business-hours`),
  updateSettings: (accountId: string, data: BusinessHoursSettings) =>
    api.put(`/accounts/${accountId}/business-hours`, data)
}

// Per-account daily assigned-chat reset schedule (settings live on the WhatsApp account)
export const dailyResetService = {
  getSettings: (accountId: string) =>
    api.get<{ data: ChatResetSettings }>(`/accounts/${accountId}/daily-reset`),
  updateSettings: (accountId: string, data: ChatResetSettings) =>
    api.put(`/accounts/${accountId}/daily-reset`, data)
}

// Organizations
export interface Organization {
  id: string
  name: string
  slug?: string
  created_at: string
}

export const organizationsService = {
  list: () => api.get<{ organizations: Organization[] }>('/organizations'),
  create: (data: { name: string }) => api.post('/organizations', data),
  // Members
  addMember: (data: { user_id?: string; email?: string; role_id?: string }) =>
    api.post('/organizations/members', data),
}

export interface Webhook {
  id: string
  name: string
  url: string
  events: string[]
  headers: Record<string, string>
  is_active: boolean
  has_secret: boolean
  created_at: string
  updated_at: string
}

export interface WebhookEvent {
  value: string
  label: string
  description: string
}

export interface Team {
  id: string
  name: string
  description: string
  assignment_strategy: 'round_robin' | 'load_balanced' | 'manual'
  per_agent_timeout_secs: number
  is_active: boolean
  member_count: number
  members?: TeamMember[]
  created_by_id?: string
  created_by_name?: string
  updated_by_id?: string
  updated_by_name?: string
  created_at: string
  updated_at: string
}

export interface TeamMember {
  id: string
  team_id?: string
  user_id: string
  role: 'manager' | 'agent'
  last_assigned_at: string | null
  // Flat structure from API
  full_name: string
  email: string
  is_available: boolean
  // Optional nested user for local additions
  user?: {
    id: string
    full_name: string
    email: string
    is_available: boolean
  }
}

export const teamsService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ teams: Team[] }>('/teams', { params }),
  get: (id: string) => api.get<{ team: Team }>(`/teams/${id}`),
  create: (data: {
    name: string
    description?: string
    assignment_strategy?: 'round_robin' | 'load_balanced' | 'manual'
    per_agent_timeout_secs?: number
  }) => api.post<{ team: Team }>('/teams', data),
  update: (id: string, data: {
    name?: string
    description?: string
    assignment_strategy?: 'round_robin' | 'load_balanced' | 'manual'
    per_agent_timeout_secs?: number
    is_active?: boolean
  }) => api.put<{ team: Team }>(`/teams/${id}`, data),
  delete: (id: string) => api.delete(`/teams/${id}`),
  // Members
  listMembers: (teamId: string) => api.get<{ members: TeamMember[] }>(`/teams/${teamId}/members`),
  addMember: (teamId: string, data: { user_id: string; role?: 'manager' | 'agent' }) =>
    api.post<{ member: TeamMember }>(`/teams/${teamId}/members`, data),
  removeMember: (teamId: string, userId: string) =>
    api.delete(`/teams/${teamId}/members/${userId}`)
}

// Audit Logs
interface AuditLogChange {
  field: string
  old_value: any
  new_value: any
}

export interface AuditLogEntry {
  id: string
  resource_type: string
  resource_id: string
  user_id: string
  user_name: string
  action: 'created' | 'updated' | 'deleted'
  changes: AuditLogChange[]
  created_at: string
}

export const auditLogsService = {
  get: (id: string) =>
    api.get<AuditLogEntry>(`/audit-logs/${id}`),
  list: (params?: {
    resource_type?: string
    resource_id?: string
    user_id?: string
    action?: string
    hide_contact_updates?: boolean
    from?: string
    to?: string
    page?: number
    limit?: number
  }) =>
    api.get<{ audit_logs: AuditLogEntry[]; total: number }>('/audit-logs', { params }),
}

export const webhooksService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ webhooks: Webhook[]; available_events: WebhookEvent[]; total?: number }>('/webhooks', { params }),
  get: (id: string) => api.get<Webhook>(`/webhooks/${id}`),
  create: (data: {
    name: string
    url: string
    events: string[]
    headers?: Record<string, string>
    secret?: string
  }) => api.post<Webhook>('/webhooks', data),
  update: (id: string, data: {
    name?: string
    url?: string
    events?: string[]
    headers?: Record<string, string>
    secret?: string
    is_active?: boolean
  }) => api.put<Webhook>(`/webhooks/${id}`, data),
  delete: (id: string) => api.delete(`/webhooks/${id}`),
  test: (id: string) => api.post(`/webhooks/${id}/test`)
}

export interface CustomAction {
  id: string
  name: string
  icon: string
  action_type: 'webhook' | 'url' | 'javascript'
  config: {
    url?: string
    method?: string
    headers?: Record<string, string>
    body?: string
    open_in_new_tab?: boolean
    code?: string
  }
  is_active: boolean
  display_order: number
  created_at: string
  updated_at: string
}

export interface ActionResult {
  success: boolean
  message?: string
  redirect_url?: string
  clipboard?: string
  toast?: {
    message: string
    type: 'success' | 'error' | 'info' | 'warning'
  }
  data?: Record<string, any>
}

export const customActionsService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ custom_actions: CustomAction[]; total?: number }>('/custom-actions', { params }),
  create: (data: {
    name: string
    icon?: string
    action_type: 'webhook' | 'url' | 'javascript'
    config: Record<string, any>
    is_active?: boolean
    display_order?: number
  }) => api.post<CustomAction>('/custom-actions', data),
  update: (id: string, data: {
    name?: string
    icon?: string
    action_type?: 'webhook' | 'url' | 'javascript'
    config?: Record<string, any>
    is_active?: boolean
    display_order?: number
  }) => api.put<CustomAction>(`/custom-actions/${id}`, data),
  delete: (id: string) => api.delete(`/custom-actions/${id}`),
  execute: (id: string, contactId: string) =>
    api.post<ActionResult>(`/custom-actions/${id}/execute`, { contact_id: contactId })
}

// Roles and Permissions
export interface Permission {
  id: string
  resource: string
  action: string
  description: string
  key: string // "resource:action"
}

export interface Role {
  id: string
  name: string
  description: string
  is_system: boolean
  is_default: boolean
  permissions: string[] // ["resource:action", ...]
  user_count: number
  created_at: string
  updated_at: string
}

export const rolesService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ roles: Role[] }>('/roles', { params }),
  get: (id: string) => api.get<Role>(`/roles/${id}`),
  create: (data: { name: string; description?: string; is_default?: boolean; permissions: string[] }) =>
    api.post<Role>('/roles', data),
  update: (id: string, data: { name?: string; description?: string; is_default?: boolean; permissions?: string[] }) =>
    api.put<Role>(`/roles/${id}`, data),
  delete: (id: string) => api.delete(`/roles/${id}`)
}

export const permissionsService = {
  list: () => api.get<{ permissions: Permission[] }>('/permissions')
}

// Tags
export interface Tag {
  name: string
  color: string
  created_at: string
  updated_at: string
}

export const tagsService = {
  list: (params?: { search?: string; page?: number; limit?: number }) =>
    api.get<{ tags: Tag[]; total?: number; page?: number; limit?: number }>('/tags', { params }),
  create: (data: { name: string; color?: string }) =>
    api.post<Tag>('/tags', data),
  update: (name: string, data: { name?: string; color?: string }) =>
    api.put<Tag>(`/tags/${encodeURIComponent(name)}`, data),
  delete: (name: string) => api.delete(`/tags/${encodeURIComponent(name)}`)
}

// Conversation Notes
export interface ConversationNote {
  id: string
  contact_id: string
  created_by_id: string
  created_by_name: string
  content: string
  created_at: string
  updated_at: string
}

export const notesService = {
  list: (contactId: string, params?: { limit?: number; before?: string }) =>
    api.get<{ notes: ConversationNote[]; total: number; has_more: boolean }>(`/contacts/${contactId}/notes`, { params }),
  create: (contactId: string, data: { content: string }) =>
    api.post<ConversationNote>(`/contacts/${contactId}/notes`, data),
  update: (contactId: string, noteId: string, data: { content: string }) =>
    api.put<ConversationNote>(`/contacts/${contactId}/notes/${noteId}`, data),
  delete: (contactId: string, noteId: string) =>
    api.delete(`/contacts/${contactId}/notes/${noteId}`)
}

// Scheduled Messages
export interface ScheduledMessage {
  id: string
  organization_id: string
  whatsapp_account: string
  contact_id: string
  message_type: string
  content: string
  media_url?: string
  media_mime_type?: string
  media_filename?: string
  template_id?: string
  template_params?: Record<string, any>
  scheduled_at: string
  status: 'pending' | 'processing' | 'sent' | 'failed' | 'cancelled'
  sent_message_id?: string
  error_message?: string
  created_by: string
  created_at: string
  updated_at: string
}

export interface ScheduledMessagePayload {
  type?: string
  content: {
    body?: string
    media_data?: string
    media_mime_type?: string
    media_filename?: string
  }
  whatsapp_account?: string
  scheduled_at: string
  template_id?: string
  template_params?: Record<string, any>
}

export const scheduledMessagesService = {
  listForContact: (contactId: string, params?: { status?: string; page?: number; limit?: number }) =>
    api.get<{ scheduled_messages: ScheduledMessage[]; total: number }>(`/contacts/${contactId}/scheduled-messages`, { params }),
  list: (params?: { status?: string; whatsapp_account?: string; page?: number; limit?: number }) =>
    api.get<{ scheduled_messages: ScheduledMessage[]; total: number }>('/scheduled-messages', { params }),
  create: (contactId: string, data: ScheduledMessagePayload) =>
    api.post<ScheduledMessage>(`/contacts/${contactId}/scheduled-messages`, data),
  update: (id: string, data: { content?: { body?: string }; scheduled_at?: string }) =>
    api.put<ScheduledMessage>(`/scheduled-messages/${id}`, data),
  cancel: (id: string) => api.delete(`/scheduled-messages/${id}`)
}

// GOWA Servers (DB-managed GOWA instances + per-instance devices)
export interface GowaServer {
  id: string
  name: string
  base_url: string
  webhook_url: string
  is_active: boolean
  has_credentials: boolean
  created_at: string
  updated_at: string
}

export interface GowaDevice {
  id: string
  phone_number?: string
  display_name: string
  state: string
  jid: string
  created_at: string
  webhook_url?: string
  webhook_events?: string
  is_connected: boolean
  is_logged_in: boolean
  linked_account?: { id: string; name: string }
}

export const gowaServersService = {
  list: () => api.get<{ instances: GowaServer[] }>('/gowa/servers'),
  get: (id: string) => api.get<{ instance: GowaServer }>(`/gowa/servers/${id}`),
  create: (data: { name: string; base_url: string; username: string; password: string; webhook_url?: string; is_active?: boolean }) =>
    api.post<{ instance: GowaServer }>('/gowa/servers', data),
  update: (id: string, data: Partial<{ name: string; base_url: string; username: string; password: string; webhook_url: string; is_active: boolean }>) =>
    api.put<{ instance: GowaServer }>(`/gowa/servers/${id}`, data),
  delete: (id: string) => api.delete(`/gowa/servers/${id}`),

  // Devices within a server
  listDevices: (serverId: string) => api.get<{ devices: GowaDevice[] }>(`/gowa/servers/${serverId}/devices`),
  createDevice: (serverId: string, data: { device_name: string }) =>
    api.post<{ device_id: string; webhook_secret: string }>(`/gowa/servers/${serverId}/devices`, data),
  deleteDevice: (serverId: string, deviceId: string) => api.delete(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}`),
  deviceQR: (serverId: string, deviceId: string) =>
    api.get<{ qr_link: string; qr_duration: number; already_connected?: boolean; jid?: string }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/qr`),
  deviceStatus: (serverId: string, deviceId: string) =>
    api.get<{ is_connected: boolean; is_logged_in: boolean; jid?: string }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/status`),
  devicePairCode: (serverId: string, deviceId: string, phone: string) =>
    api.post<{ pair_code: string; already_connected?: boolean; jid?: string }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/pair-code`, { phone }),
  deviceLogout: (serverId: string, deviceId: string) =>
    api.post(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/logout`),
  deviceReconnect: (serverId: string, deviceId: string) =>
    api.post(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/reconnect`),
  // Backfills the WhatsAppAccount row for a device that exists on the GOWA
  // server but has no account row in gowa-ui. Required for devices created
  // before the provisioning fix, otherwise their chats never reach the inbox.
  deviceSync: (serverId: string, deviceId: string) =>
    api.post<{ device_id: string; account_id: string; account_name: string; jid?: string; webhook_unsupported?: boolean }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/sync`),
  // Imports the device's chat list from GOWA into the gowa-ui contacts table,
  // so the Contacts page is populated for a connected device without waiting
  // for an inbound message. Idempotent; safe to run repeatedly.
  deviceSyncContacts: (serverId: string, deviceId: string) =>
    api.post<{ device_id: string; synced: number; created: number; total: number }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/sync-contacts`),
  getDeviceWebhook: (serverId: string, deviceId: string) =>
    api.get<{ webhook: { webhook_url: string; webhook_events: string; webhook_insecure_skip_verify: boolean } }>(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/webhook`),
  setDeviceWebhook: (serverId: string, deviceId: string, data: { webhook_url: string; webhook_events: string; webhook_insecure_skip_verify?: boolean }) =>
    api.put(`/gowa/servers/${serverId}/devices/${encodeURIComponent(deviceId)}/webhook`, data),
}
