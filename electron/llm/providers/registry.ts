import { claudeCodeProvider } from './claude-code';
import { openRouterProvider } from './openrouter';
import { anthropicProvider } from './anthropic';
import { openaiProvider } from './openai';
import { geminiProvider } from './gemini';
import type { ProviderClient, ProviderId } from './types';

// Fixed priority order. Claude Code (subscription) first when enabled, since
// it costs nothing extra; then OpenRouter and the keyed APIs as fallback.
export const PROVIDER_ORDER: ProviderId[] = ['claudecode', 'openrouter', 'anthropic', 'openai', 'gemini'];

const REGISTRY: Record<ProviderId, ProviderClient> = {
  claudecode: claudeCodeProvider,
  openrouter: openRouterProvider,
  anthropic: anthropicProvider,
  openai: openaiProvider,
  gemini: geminiProvider,
};

export function getProvider(id: ProviderId): ProviderClient {
  return REGISTRY[id];
}

export function getAllProviders(): ProviderClient[] {
  return PROVIDER_ORDER.map((id) => REGISTRY[id]);
}
