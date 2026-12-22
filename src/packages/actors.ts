import type { CallerProvenance, Provenance } from "../contracts.ts";

// Who a Call acts as: the ID of its first principal. A display name can be
// shared, and a claim must tell two workers of one name apart.

const UNATTRIBUTED = "";

export const actorOf = (
  provenance: CallerProvenance | Provenance | undefined,
): string => provenance?.principals?.[0]?.id ?? UNATTRIBUTED;
