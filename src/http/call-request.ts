import type { Fault, JsonValue, Metadata, ResourceId } from "../contracts.ts";
import { jsonValueSchema, LIMITS } from "../contracts.ts";
import { type CallRequest, callRequestSchema } from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { linesOf } from "../domain/backup.ts";
import { invalid, malformed } from "../domain/fault.ts";
import { withMember } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import type { InstalledOperation } from "../domain/packages/operations.ts";
import { bindObject, bindQuery } from "../domain/query-arguments.ts";
import { bindArguments, type CallContract } from "../engine/call.ts";
import { duplicateMembers, parseJson, parseJsonWith } from "../parsing.ts";
import { ok, type Result } from "../result.ts";
import type { CallEngine } from "../store.ts";
import { readText } from "./body.ts";
import { type Exchange, type Intake, withNamedFormat } from "./exchange.ts";
import { mirrors, type Preference, requestFormat } from "./formats.ts";
import {
  readMetadata,
  refuseDeclared,
  refuseImportKey,
  refuseReserved,
  REQUEST_METADATA_HEADER,
} from "./metadata.ts";
import {
  ARGUMENTS_CONTROL,
  CONTROL_PREFIX,
  FORMAT_CONTROL,
  PAGE_SIZE_CONTROL,
  type Pairs,
  readPairs,
  readQuery,
  takeControl,
} from "./query.ts";

// One Call as either method sends it: the Request, how its reply is wanted,
// and the contract it is read under.
export type CallIntake = Readonly<{
  exchange: Exchange;
  request: CallRequest;
  contract: CallContract;
  size: string | undefined;
}>;

const carriesBody = ({ headers }: Request): boolean =>
  headers.has("transfer-encoding") ||
  Number(headers.get("content-length") ?? 0) > 0;

// `GET`: the arguments are the query, and everything else a header.
export function readGetCall(
  intake: Intake,
  input: Readonly<{ operation: InstalledOperation; contract: CallContract }>,
): Result<CallIntake, Fault> {
  const { scope, request, url } = intake;
  const { operation, contract } = input;
  if (carriesBody(request)) return invalid("A GET Call carries no body");
  const refused = refuseImportKey(request);
  if (!refused.ok) return refused;
  const metadata = readMetadata(request);
  if (!metadata.ok) return metadata;
  const pairs = readPairs(url.search, "space");
  if (!pairs.ok) return pairs;
  const format = takeControl(pairs.value, FORMAT_CONTROL);
  if (!format.ok) return format;
  const size = takeControl(format.value.rest, PAGE_SIZE_CONTROL);
  if (!size.ok) return size;
  const { catalog } = scope.store;
  const supplied = readArguments(catalog, operation, size.value.rest);
  if (!supplied.ok) return supplied;
  // What the arguments get wrong is told before how the answer is wanted.
  const bound = bindArguments({
    catalog,
    operation,
    arguments: supplied.value,
  });
  if (!bound.ok) return bound;
  const exchange = withNamedFormat(intake, pairs.value);
  return exchange.ok ?
      ok({
        exchange: exchange.value,
        contract,
        size: size.value.value,
        request: {
          arguments: supplied.value,
          ...(metadata.value === undefined ? {} : { metadata: metadata.value }),
        },
      })
    : exchange;
}

// One parameter an argument, or one object that holds them all.
function readArguments(
  { schemas }: Catalog,
  operation: InstalledOperation,
  pairs: Pairs,
): Result<Metadata, Fault> {
  const object = takeControl(pairs, ARGUMENTS_CONTROL);
  if (!object.ok) return object;
  const { value, rest } = object.value;
  const unknown = rest.find(([name]) => name.startsWith(CONTROL_PREFIX));
  if (unknown !== undefined)
    return invalid(`Unknown query parameter: ${unknown[0]}`);
  if (value === undefined) return bindQuery(schemas, operation, rest);
  return rest.length === 0 ?
      bindObject(schemas, operation, value)
    : invalid(`${ARGUMENTS_CONTROL} holds every argument, or none`);
}

const UPLOADS: ReadonlyArray<TransferFormat> = ["json", "jsonl"];

// `POST`: the Request is the body, or its first line with the items of the one
// sequence parameter after it.
export async function readPostCall(
  intake: Intake,
  input: Readonly<{
    engine: CallEngine;
    operation: ResourceId;
    // The operation as it is installed now, if it still is.
    installed: CallContract | undefined;
  }>,
): Promise<Result<CallIntake, Fault>> {
  const { request: http } = intake;
  const { engine, operation, installed } = input;
  const media = requestFormat(http, installed?.requestFormats ?? UPLOADS);
  if (!media.ok) return media;
  const text = await readText(http, LIMITS.requestBodyBytes);
  if (!text.ok) return text;
  const lines = media.value === "json" ? ok([text.value]) : linesOf(text.value);
  if (!lines.ok) return lines;
  const [first = "", ...items] = lines.value;
  const parsed = parseRequest(first);
  if (!parsed.ok) return parsed;
  // A key keeps the contract it was accepted under.
  const { idempotencyKey: key } = parsed.value;
  const contract =
    installed === undefined || key !== undefined ?
      await engine.contract({ operation, key })
    : ok(installed);
  if (!contract.ok) return contract;
  const accepted = requestFormat(http, contract.value.requestFormats);
  if (!accepted.ok) return accepted;
  const request =
    accepted.value === "jsonl" ?
      bindItems({ request: parsed.value, contract: contract.value, items })
    : parsed;
  if (!request.ok) return request;
  const context = checkContext(intake, { text: first, request: request.value });
  return context.ok ?
      ok({
        request: request.value,
        contract: contract.value,
        size: context.value.size,
        exchange: {
          ...intake,
          query: [],
          preference: context.value.preference,
        },
      })
    : context;
}

function parseRequest(text: string): Result<CallRequest, Fault> {
  const request = parseJsonWith(text, callRequestSchema);
  if (!request.ok) return malformed(request.error);
  const repeated = duplicateMembers(text).find((path) => !inMetadata(path));
  return repeated === undefined ? request : (
      malformed(`Repeated member: ${repeated.join(".")}`)
    );
}

const inMetadata = (path: ReadonlyArray<string>): boolean =>
  path[0] === "metadata" && path.length > 1;

// What a well-formed Request says beside its arguments, checked against what
// the headers and the query say.
function checkContext(
  { request: http, url }: Intake,
  { text, request }: Readonly<{ text: string; request: CallRequest }>,
): Result<
  Readonly<{ preference: Preference; size: string | undefined }>,
  Fault
> {
  const repeated = duplicateMembers(text).find(inMetadata);
  if (repeated !== undefined)
    return invalid(`Repeated member: ${repeated.join(".")}`);
  for (const checked of [
    refuseReserved(request.metadata ?? {}),
    refuseDeclared(http),
    refuseImportKey(http),
  ])
    if (!checked.ok) return checked;
  if (http.headers.has(REQUEST_METADATA_HEADER))
    return invalid("A POST Call carries its metadata in the Request");
  const pairs = readPairs(url.search, "literal");
  if (!pairs.ok) return pairs;
  const controls = readQuery(pairs.value, [PAGE_SIZE_CONTROL]);
  if (!controls.ok) return controls;
  const accept = http.headers.get("accept");
  const { outputFormat: format } = request;
  if (format !== undefined && !mirrors(accept, format))
    return invalid("Accept excludes the outputFormat of the Request");
  return ok({
    size: controls.value[PAGE_SIZE_CONTROL],
    preference: {
      accept,
      ...(format === undefined ? {} : { named: { format, by: "request" } }),
    },
  });
}

// The lines after the first are the items of the one sequence parameter.
function bindItems(
  input: Readonly<{
    request: CallRequest;
    contract: CallContract;
    items: ReadonlyArray<string>;
  }>,
): Result<CallRequest, Fault> {
  const { request, contract, items } = input;
  const { upload } = contract;
  if (upload === undefined)
    return malformed("This operation takes no uploaded sequence");
  if (Object.hasOwn(request.arguments, upload))
    return malformed(`${upload} is bound by the lines after the first`);
  const values: JsonValue[] = [];
  for (const [index, line] of items.entries()) {
    const value = parseJson(line);
    if (!value.ok)
      return malformed(`Line ${index + 2}: ${value.error.message}`);
    const [repeated] = duplicateMembers(line);
    if (repeated !== undefined)
      return malformed(
        `Line ${index + 2}: repeated member ${repeated.join(".")}`,
      );
    values.push(jsonValueSchema.parse(value.value));
  }
  const bound: Metadata = withMember(request.arguments, upload, values);
  return ok({ ...request, arguments: bound });
}
