export interface User {
  id: string;
  email: string | null;
  created_at: number;
}

export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  PROXY_CREDS_KV: KVNamespace;
  CATALOG: DurableObjectNamespace;
  SESSION_DO: DurableObjectNamespace;
  WINDOW_PAUSE_MS?: string;
  LOAD_JOB_QUEUE: Queue<{ jobId: string; lookbackDays?: number; drain?: boolean }>;
  DEV_TOKEN: string;
  DEV_USER_ID: string;
  ENABLE_OAUTH: string;
  ENABLE_DEV_AUTH: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  JWT_SECRET: string;
  ALLOWED_ORIGIN: string;
  ALLOW_ORIGIN_SUBDOMAINS: string;
  DEFAULT_OAUTH_PROVIDER?: string;
  MAX_PAGINATION_PAGES?: string;
  /** User id allowed to wake the Worker-owned container (wake-on-query). Unset = nobody. */
  CONTAINER_OWNER_USER_ID?: string;
}
