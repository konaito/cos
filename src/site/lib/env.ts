export type SiteEnv = {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  VERIFY_CLIENT_ID?: string;
  // Worker の secret。void.config.ts の vars には入れない
  COS_OWNER_EMAIL?: string;
  COS_API_ORIGIN?: string;
  COS_API_CLIENT_ID?: string;
  COS_API_CLIENT_SECRET?: string;
};
