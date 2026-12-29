// What the resources of a Brain's scope are called.

export const NICIA = "urn:nicia:brain:1.0.0";
export const RECORD = { type: "Record", authority: NICIA } as const;
export const PROPOSAL = { type: "Proposal", authority: NICIA } as const;

// A record's ID holds no slash, so a proposal's can never be one.
export const PROPOSALS = "proposals/";
