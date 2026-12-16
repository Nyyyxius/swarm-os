/** OPENROUTER — the API key the `opencode` agent provider spawns with. */
import { ProviderKeySection } from './ProviderKeySection';

export function OpenRouterKeySection() {
  return (
    <ProviderKeySection
      field="openrouterApiKey"
      vendor="OpenRouter"
      heading="OPENROUTER"
      inputId="openrouter-api-key-input"
      label="API KEY"
      placeholder="sk-or-v1-…"
      saveLabel="SAVE KEY"
      provider="opencode"
      help={
        <>
          used by <code>opencode</code> agents (models via OpenRouter)
        </>
      }
    />
  );
}
