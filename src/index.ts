/**
 * Public entry point of the package. It re-exports the codec, blob store, schema pipeline, transforms,
 * hashing, host interface, git layer and lock. Modules not re-exported here are internal.
 */
export { BlobError, EmitError, FrameError, GitError, ParseError, SchemaError, type Issue } from "./errors.ts";
export {
  BlobData,
  BlobRef,
  MAX_DEPTH,
  TAG_NAME,
  Tagged,
  fromPlain,
  isEntry,
  toPlain,
  valueEquals,
  type Entry,
  type Value,
} from "./value.ts";
export { emitEntry } from "./emit.ts";
export { parseEntry, type ParseOptions } from "./parse.ts";
export {
  appendEntry,
  decodeSpan,
  decodeStrict,
  encodeEntry,
  endsCleanly,
  lastCompleteSpan,
  parseFile,
  peekTag,
  scan,
  type ParsedFile,
  type ScanResult,
  type Span,
} from "./frame.ts";
export {
  MemoryBlobStore,
  TEXT_MIME,
  externalize,
  externalizeValue,
  resolve,
  sha256Hex,
  type BlobStore,
  type ExternalizeOptions,
  type ResolveOptions,
} from "./blobs.ts";
export {
  Pipeline,
  TAG_KEY,
  VALUE_KEY,
  defineEntry,
  objectToValue,
  valueToObject,
  type DecodeFailure,
  type DecodeResult,
  type EntryType,
  type PipelineOptions,
} from "./schema.ts";
export { externalizeLarge, mapStrings, mapValueStrings, redact, wellFormed, type Transform } from "./transforms.ts";
export { canonicalText, hashValue, sortKeysDeep } from "./hash.ts";
export type { ExecOptions, ExecResult, FileStat, Fs, Host, HostProcess, PathOps, RunOutcome, RunSpec } from "./host.ts";
export * from "./git/index.ts";
export { LockHeldError, acquireLock, withLock, type Lock, type LockInfo, type LockOptions } from "./lock.ts";

// What the other systems need as well (added by need, ADR 45).
export { type ConfigResult, editConfig, loadConfigDocument, parseConfig } from "./config.ts";
export { asJson, asString, hasCode, isJson, type Json, jsonList, jsonOr, parseJsonObject, wireIndex } from "./json.ts";
export { JsonlWriter, readJsonl } from "./jsonl.ts";
export { nth } from "./nth.ts";
export { streamChunks } from "./stream.ts";
export {
  nodeAt,
  parse,
  type ParseResult,
  pattern,
  record,
  rules,
  safeParse,
  said,
  section,
  strictObject,
  withDefault,
} from "./validate.ts";
