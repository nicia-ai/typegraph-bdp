import type { Fault, Metadata } from "../contracts.ts";
import { metadataSchema, PROTOCOL_VERSION } from "../contracts.ts";
import { invalid } from "../domain/fault.ts";
import { duplicateMembers, parseJsonWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import type { Route } from "./route.ts";

// What request headers say beside the credentials and the preferred media: the
// contract the client speaks and the service metadata it sends.

export const VERSION_HEADER = "BDP-Version";
export const REQUEST_METADATA_HEADER = "BDP-Request-Metadata";
export const IMPORT_KEY_HEADER = "BDP-Import-Key";
const METADATA_FIELD = "bdp-meta-";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

// Refuses every contract but the one served. A continuation is bound to the
// contract that issued it, so naming another there is a contradiction.
export function readVersion(
  request: Request,
  route: Route | undefined,
): Result<undefined, Fault> {
  const asked = request.headers.get(VERSION_HEADER);
  if (asked === null || asked === PROTOCOL_VERSION) return ok(undefined);
  if (!VERSION.test(asked))
    return invalid(`${VERSION_HEADER} names one exact version`);
  if (route?.kind === "pages" || route?.kind === "imports")
    return invalid(`This continuation belongs to version ${PROTOCOL_VERSION}`);
  return err({
    code: "unsupported-version",
    detail: `This scope serves version ${PROTOCOL_VERSION}`,
  });
}

// Client output preferences travel in `Accept` and `outputFormat` alone.
const OUTPUT_MODE = "outputmode";
export function refuseReserved(metadata: Metadata): Result<undefined, Fault> {
  const reserved = Object.keys(metadata).find(
    (name) => name.toLowerCase() === OUTPUT_MODE,
  );
  return reserved === undefined ?
      ok(undefined)
    : invalid(`The metadata name ${reserved} is reserved. Use Accept`);
}

// The capabilities declare no service metadata, so a field for one declared key
// is always unknown, and every key travels in the one shared field.
export function refuseDeclared(request: Request): Result<undefined, Fault> {
  const field = [...request.headers.keys()].find((name) =>
    name.startsWith(METADATA_FIELD),
  );
  return field === undefined ?
      ok(undefined)
    : invalid(`Undeclared service metadata: ${field}`);
}

export const refuseImportKey = ({
  headers,
}: Request): Result<undefined, Fault> =>
  headers.has(IMPORT_KEY_HEADER) ?
    invalid(`${IMPORT_KEY_HEADER} only starts a segmented import`)
  : ok(undefined);

export function readMetadata(
  request: Request,
): Result<Metadata | undefined, Fault> {
  const declared = refuseDeclared(request);
  if (!declared.ok) return declared;
  const text = request.headers.get(REQUEST_METADATA_HEADER);
  if (text === null) return ok(undefined);
  if (!/^[\t -~]*$/u.test(text))
    return invalid(`${REQUEST_METADATA_HEADER} is not ASCII`);
  const metadata = parseJsonWith(text, metadataSchema);
  if (!metadata.ok)
    return invalid(`${REQUEST_METADATA_HEADER}: ${metadata.error}`);
  const [repeated] = duplicateMembers(text);
  if (repeated !== undefined)
    return invalid(`${REQUEST_METADATA_HEADER} repeats ${repeated.join(".")}`);
  const reserved = refuseReserved(metadata.value);
  return reserved.ok ? metadata : reserved;
}
