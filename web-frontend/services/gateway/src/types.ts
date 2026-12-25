export interface DeviceConfig {
  id: string;
  label: string;
  ui: string;
  binding: 'MAC1' | 'PC1';
  key: 'BRIDGE_KEY_MAC1' | 'BRIDGE_KEY_PC1';
}

export interface WorkerEnv {
  FAIRY_DIRECT_ORIGINS?: string;
  FAIRY_DIRECT_SIGNING_JWK?: string;
  FAIRY_DIRECT_ACCESS_AUD?: string;
  FAIRY_NAS_ENCRYPTION_JWK?: string;
  FAIRY_CODE_TOKEN?: string;
  MAC1?: Fetcher;
  PC1?: Fetcher;
  NAS_CHAT?: Fetcher;
  NAS_MODELS?: Fetcher;
  NAS_AMBIENT?: Fetcher;
  NAS_CONNECTOR?: Fetcher;
  MODEL_ADMIN_TOKEN?: string;
  FAIRY_INTEROP_TOKEN?: string;
  BRIDGE_KEY_MAC1?: string;
  BRIDGE_KEY_PC1?: string;
  APP_HOST?: string;
  DSH_DEVICE_HOST?: string;
  DSH_FORWARD_HOST?: string;
  NOTIFICATIONS?: DurableObjectNamespace;
  PORTAL_ASSETS?: Fetcher;
  PORTAL_LOCAL_PREVIEW?: string;
  PORTAL_LOCAL_LAN_ORIGIN?: string;
  PORTAL_CHAT_API_PREFIX?: string;
  PORTAL_MEMORY_API_PREFIX?: string;
  PORTAL_CHAT_UPSTREAM_BASE?: string;
  PORTAL_MEMORY_UPSTREAM_BASE?: string;
  PORTAL_MODELS_UPSTREAM_BASE?: string;
  PORTAL_AMBIENT_UPSTREAM_BASE?: string;
  PORTAL_CONNECTOR_UPSTREAM_BASE?: string;
}
