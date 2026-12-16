/**
 * KILO — the gateway API key the `kilo` agent provider spawns with.
 *
 * The help text says where the key comes from because the obvious move is the
 * wrong one: signing in with `kilo` on the host does nothing for an agent, the
 * CLI keeps that account in the OS keychain.
 */
import { ProviderKeySection } from './ProviderKeySection';

export function KiloKeySection() {
  return (
    <ProviderKeySection
      field="kiloApiKey"
      vendor="Kilo"
      heading="KILO"
      inputId="kilo-api-key-input"
      label="KILO API KEY"
      placeholder="paste the key from app.kilo.ai"
      saveLabel="SAVE KILO KEY"
      provider="kilo"
      help={
        <>
          used by <code>kilo</code> agents (models via the Kilo Gateway) · an API
          key from app.kilo.ai, not a <code>kilo</code> sign-in on the host
        </>
      }
    />
  );
}
