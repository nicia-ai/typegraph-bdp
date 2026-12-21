import type { CallerProvenance, Provenance } from "../contracts.ts";

// The native string a principal is attributed by.

const UNATTRIBUTED = "";

export function actorOf(
  provenance: CallerProvenance | Provenance | undefined,
): string {
  const [principal] = provenance?.principals ?? [];
  return principal?.displayName ?? principal?.id ?? UNATTRIBUTED;
}
