import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import type { Overlay, SourceFile, WorkerCall } from '../types.js';

const MAX_FILES = 12;
const MAX_BYTES = 64 * 1024;
const MAX_PATH_CHARS = 256;
const UTF8 = new TextEncoder();
const COMPONENT_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const PRIVATE_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_ecdsa_sk',
  'id_ed25519_sk',
]);
const PRIVATE_SUFFIXES = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.pkcs12',
  '.keystore',
  '.jks',
];
const METADATA_COMPONENTS = new Set(['__macosx']);

/**
 * Builds an isolated in-memory overlay from a bounded source snapshot.
 *
 * Copies each accepted file into independent `original` and `current`
 * maps so later tool mutations cannot rewrite the baseline used by
 * `patchFor`. Throws a safe `Error` when the snapshot violates path,
 * size, uniqueness, or text constraints. Error text never includes
 * file contents.
 *
 * @remarks
 * Limits: at most 12 files and 64 KiB of aggregate UTF-8 content.
 * Paths must already be simple relative POSIX names. Traversal,
 * metadata components, dot files, and obvious private-key names are
 * rejected. Binary NULs are rejected.
 */
export function makeOverlay(files: readonly SourceFile[]): Overlay {
  if (!Array.isArray(files)) {
    throw new Error('overlay input must be an array of source files');
  }
  if (files.length > MAX_FILES) {
    throw new Error('overlay input exceeds the file count limit');
  }

  const original = new Map<string, string>();
  let aggregate = 0;

  for (const file of files) {
    if (!isSourceFile(file)) {
      throw new Error('overlay input contains an invalid source file');
    }
    const pathError = describePathProblem(file.path);
    if (pathError !== undefined) {
      throw new Error(pathError);
    }
    const contentError = describeContentProblem(file.content);
    if (contentError !== undefined) {
      throw new Error(contentError);
    }
    if (original.has(file.path)) {
      throw new Error('overlay input contains a duplicate path');
    }
    aggregate += utf8Bytes(file.content);
    if (aggregate > MAX_BYTES) {
      throw new Error('overlay input exceeds the aggregate size limit');
    }
    original.set(file.path, file.content);
  }

  return {
    original,
    current: new Map(original),
  };
}

/**
 * Applies one worker tool call to the overlay and returns a string
 * result the worker can inspect or retry from.
 *
 * Supported JSON tools: `read_file` `{path}`, `replace_text`
 * `{path,before,after}` with a unique exact match, and `create_file`
 * `{path,content}` for new paths only. Invalid calls, missing files,
 * non-unique matches, and limit violations return a stable
 * `error: ...` string and leave the overlay unchanged. File deletes
 * are not supported.
 */
export function executeTool(overlay: Overlay, call: WorkerCall): string {
  if (!isOverlay(overlay)) {
    return toolError('overlay is invalid');
  }
  if (!isWorkerCall(call)) {
    return toolError('tool call is invalid');
  }
  if (utf8Bytes(call.arguments) > MAX_BYTES) {
    return toolError('tool arguments exceed the size limit');
  }

  const args = parseArgs(call.arguments);
  if (args === undefined) {
    return toolError('tool arguments must be a JSON object');
  }

  if (call.name === 'read_file') {
    return readFile(overlay, args);
  }
  if (call.name === 'replace_text') {
    return replaceText(overlay, args);
  }
  if (call.name === 'create_file') {
    return createFile(overlay, args);
  }
  return toolError('unknown tool');
}

/**
 * Produces a unified diff of overlay mutations suitable for
 * `git apply`.
 *
 * Unchanged files are omitted. New files use `/dev/null` plus a
 * `new file mode` header. Content edits, including trailing-newline
 * changes, are emitted with the installed `diff` package. The result
 * is empty when the overlay matches its baseline. File deletions are
 * never emitted.
 */
export function patchFor(overlay: Overlay): string {
  if (!isOverlay(overlay)) {
    throw new Error('overlay is invalid');
  }

  const paths = [...overlay.current.keys()].sort();
  const parts: string[] = [];

  for (const path of paths) {
    const next = overlay.current.get(path);
    if (next === undefined) {
      continue;
    }
    const previous = overlay.original.get(path);
    if (previous === next) {
      continue;
    }
    parts.push(formatFilePatch(path, previous, next));
  }

  return parts.join('');
}

/**
 * Returns UTF-8 byte length for overlay and argument bounds.
 */
function utf8Bytes(value: string): number {
  return UTF8.encode(value).length;
}

/**
 * Narrows an unknown snapshot entry to a source file record.
 */
function isSourceFile(value: unknown): value is SourceFile {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as { path?: unknown; content?: unknown };
  return typeof record.path === 'string' && typeof record.content === 'string';
}

/**
 * Confirms the overlay exposes the two maps required by this slice.
 */
function isOverlay(value: Overlay): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    value.original instanceof Map &&
    value.current instanceof Map
  );
}

/**
 * Confirms a worker call has the string fields this executor reads.
 */
function isWorkerCall(value: WorkerCall): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.name === 'string' &&
    typeof value.arguments === 'string'
  );
}

/**
 * Describes why a path is unsafe or non-canonical, if it is.
 *
 * Accepts only already-normalized simple relative POSIX paths.
 */
function describePathProblem(path: string): string | undefined {
  if (path.length === 0) {
    return 'path must be a non-empty relative POSIX path';
  }
  if (path.length > MAX_PATH_CHARS) {
    return 'path exceeds the length limit';
  }
  if (path.includes('\0') || path.includes('\\')) {
    return 'path must be a simple relative POSIX path';
  }
  if (path.startsWith('/') || path.endsWith('/')) {
    return 'path must be a simple relative POSIX path';
  }

  const parts = path.split('/');
  for (const part of parts) {
    if (part.length === 0) {
      return 'path must be a simple relative POSIX path';
    }
    if (part === '.' || part === '..') {
      return 'path traversal is not allowed';
    }
    if (part.startsWith('.')) {
      return 'dot files and metadata paths are not allowed';
    }
    if (METADATA_COMPONENTS.has(part.toLowerCase())) {
      return 'dot files and metadata paths are not allowed';
    }
    if (!COMPONENT_PATTERN.test(part)) {
      return 'path must be a simple relative POSIX path';
    }
  }
  if (isPrivateKeyPath(path)) {
    return 'private key paths are not allowed';
  }
  return undefined;
}

/**
 * Detects obvious private-key filenames without inspecting content.
 */
function isPrivateKeyPath(path: string): boolean {
  const slash = path.lastIndexOf('/');
  const base = slash === -1 ? path : path.slice(slash + 1);
  const lower = base.toLowerCase();
  if (PRIVATE_BASENAMES.has(lower)) {
    return true;
  }
  return PRIVATE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Describes why file text cannot enter the overlay, if it cannot.
 */
function describeContentProblem(content: string): string | undefined {
  if (content.includes('\0')) {
    return 'binary content is not allowed';
  }
  if (utf8Bytes(content) > MAX_BYTES) {
    return 'file content exceeds the size limit';
  }
  return undefined;
}

/**
 * Parses tool arguments into a plain object, or `undefined` on failure.
 */
function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Reads a required string field from parsed tool arguments.
 */
function readStringField(
  args: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = args[field];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Formats a retryable tool failure without echoing file contents.
 */
function toolError(message: string): string {
  return `error: ${message}`;
}

/**
 * Returns the current text of one overlay path.
 */
function readFile(overlay: Overlay, args: Record<string, unknown>): string {
  const path = readStringField(args, 'path');
  if (path === undefined) {
    return toolError('read_file requires a string path');
  }
  const pathError = describePathProblem(path);
  if (pathError !== undefined) {
    return toolError(pathError);
  }
  const content = overlay.current.get(path);
  if (content === undefined) {
    return toolError('file not found');
  }
  return content;
}

/**
 * Replaces one unique exact substring in an existing overlay file.
 */
function replaceText(overlay: Overlay, args: Record<string, unknown>): string {
  const path = readStringField(args, 'path');
  const before = readStringField(args, 'before');
  const after = readStringField(args, 'after');
  if (path === undefined || before === undefined || after === undefined) {
    return toolError('replace_text requires string path, before, and after');
  }
  const pathError = describePathProblem(path);
  if (pathError !== undefined) {
    return toolError(pathError);
  }
  if (before.length === 0) {
    return toolError('replace_text before must be a non-empty string');
  }
  const contentError = describeContentProblem(after);
  if (contentError !== undefined) {
    return toolError(contentError);
  }
  const content = overlay.current.get(path);
  if (content === undefined) {
    return toolError('file not found');
  }

  const matches = countOccurrences(content, before);
  if (matches === 0) {
    return toolError('replace_text found no match');
  }
  if (matches > 1) {
    return toolError('replace_text match is not unique');
  }

  const index = content.indexOf(before);
  const next =
    content.slice(0, index) + after + content.slice(index + before.length);
  const sizeError = describeMutationSize(overlay, path, next, false);
  if (sizeError !== undefined) {
    return toolError(sizeError);
  }
  overlay.current.set(path, next);
  return 'ok';
}

/**
 * Adds a new overlay file. Existing paths are rejected.
 */
function createFile(overlay: Overlay, args: Record<string, unknown>): string {
  const path = readStringField(args, 'path');
  const content = readStringField(args, 'content');
  if (path === undefined || content === undefined) {
    return toolError('create_file requires string path and content');
  }
  const pathError = describePathProblem(path);
  if (pathError !== undefined) {
    return toolError(pathError);
  }
  const contentError = describeContentProblem(content);
  if (contentError !== undefined) {
    return toolError(contentError);
  }
  if (overlay.current.has(path)) {
    return toolError('create_file path already exists');
  }
  const sizeError = describeMutationSize(overlay, path, content, true);
  if (sizeError !== undefined) {
    return toolError(sizeError);
  }
  overlay.current.set(path, content);
  return 'ok';
}

/**
 * Counts exact substring matches, including overlapping hits.
 */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) {
      break;
    }
    count += 1;
    if (count > 1) {
      return count;
    }
    from = index + 1;
  }
  return count;
}

/**
 * Checks whether a pending write would exceed overlay bounds.
 */
function describeMutationSize(
  overlay: Overlay,
  path: string,
  next: string,
  creating: boolean,
): string | undefined {
  if (creating && overlay.current.size >= MAX_FILES) {
    return 'overlay exceeds the file count limit';
  }
  let aggregate = utf8Bytes(next);
  for (const [existingPath, content] of overlay.current) {
    if (existingPath === path) {
      continue;
    }
    aggregate += utf8Bytes(content);
  }
  if (aggregate > MAX_BYTES) {
    return 'overlay exceeds the aggregate size limit';
  }
  return undefined;
}

/**
 * Formats one git-applyable unified diff for a changed overlay path.
 */
function formatFilePatch(
  path: string,
  previous: string | undefined,
  next: string,
): string {
  const created = previous === undefined;
  const body = createTwoFilesPatch(
    created ? '/dev/null' : `a/${path}`,
    `b/${path}`,
    previous ?? '',
    next,
    undefined,
    undefined,
    { headerOptions: FILE_HEADERS_ONLY },
  );
  if (created) {
    return `diff --git a/${path} b/${path}\nnew file mode 100644\n${body}`;
  }
  return `diff --git a/${path} b/${path}\n${body}`;
}
