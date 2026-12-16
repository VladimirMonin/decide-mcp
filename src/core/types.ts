export const MODEL_ALIASES = ["gemini", "gemini2", "ms", "jev", "luna"] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

export const PROVIDER_NAMES = ["polza", "openrouter", "google"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];
