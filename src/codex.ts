export const CODEX_PROVIDER = "openai-codex";
export const FAST_STATUS = "pi-bar:codex-fast";
export const FAST_ICON = "⚡";
export const PERSISTENT_STATUS = "pi-bar:codex-persistent";
export const PERSISTENT_ICON = "♾️";
export const supportsPersistent = (provider: string, model: string) =>
  (provider === CODEX_PROVIDER || provider === "openai") && model === "gpt-6.3-astra";
