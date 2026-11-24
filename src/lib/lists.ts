/**
 * Reading Slack Lists. Pure helpers: parse a list link, turn the raw
 * `lists.records.*` payloads into records keyed by column name, and filter them.
 * No Slack calls are made here; the commands fetch and pass the data in.
 *
 * Shapes (checked against a live list): a record is `{ id, list_id,
 * date_created, created_by, updated_by, thread_ts, fields: [...] }`, and each
 * field is `{ key, column_id, value, ...typed }` where the typed member is one
 * of `text`/`rich_text`, `select`, `user`, `timestamp`, `link`, `message` or
 * `attachment`. The column definitions (`list_metadata.schema`) come with the
 * list file, from `files.info` or `lists.records.info`.
 */

import { InvalidInputError } from './cli-errors.ts';
import { isSlackUrl, normalizeIdentifier, workspaceOf } from './slack-url-parser.ts';

export interface ListColumn {
  id: string;
  name: string;
  key: string;
  type: string;
  is_primary_column?: boolean;
  options?: { choices?: Array<{ value: string; label: string }>; format?: string };
}

export interface ListTarget {
  listId: string;
  recordId?: string;
  /** Workspace subdomain of a link, for the cross-workspace warning. */
  workspace?: string;
}

const LIST_ID_PATTERN = /^F[A-Z0-9]{6,}$/;
const RECORD_ID_PATTERN = /^Rec[A-Z0-9]{6,}$/;

/**
 * Resolve what to read from a list ID or a list link, plus an optional record
 * (`--record`, or `?record_id=` on a link; the option wins). A link looks like
 * https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789.
 */
export function parseListTarget(input: string, record?: string): ListTarget {
  const raw = input.trim().replace(/^<|>$/g, '');
  let recordId: string | undefined;
  let listId: string;
  if (isSlackUrl(raw)) {
    const url = new URL(raw);
    const match = url.pathname.match(/\/(F[A-Z0-9]{6,})(?:\/|$)/);
    if (!match) {
      throw new InvalidInputError(`No list ID (F...) in "${input}". Use a link like https://acme.slack.com/lists/T0123456789/F0123456789`);
    }
    listId = match[1];
    recordId = url.searchParams.get('record_id') ?? undefined;
  } else {
    listId = normalizeIdentifier(raw, 'file', '<list-id>');
  }
  if (!LIST_ID_PATTERN.test(listId)) {
    throw new InvalidInputError(`"${input}" is not a list ID (F...) or a list link`);
  }
  if (record !== undefined) recordId = record.trim();
  if (recordId !== undefined && !RECORD_ID_PATTERN.test(recordId)) {
    throw new InvalidInputError(`"${recordId}" is not a record ID (Rec...)`);
  }
  return { listId, recordId, workspace: workspaceOf(raw) };
}

/** One column's value, as printed. */
export type ListValue = string | number | boolean | null | ListValue[] | { [key: string]: ListValue };

export interface ListFieldOut {
  column: string;
  type: string;
  value: ListValue;
}

/** Plain text of a rich_text block array (Slack Block Kit rich text). */
export function richTextToPlain(blocks: unknown): string {
  const parts: string[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'text': parts.push(node.text ?? ''); return;
      case 'link': parts.push(node.text ? `${node.text} (${node.url})` : (node.url ?? '')); return;
      case 'user': parts.push(`<@${node.user_id}>`); return;
      case 'channel': parts.push(`<#${node.channel_id}>`); return;
      case 'emoji': parts.push(`:${node.name}:`); return;
      case 'rich_text_list':
        (node.elements ?? []).forEach((el: any, i: number) => {
          parts.push(node.style === 'ordered' ? `${i + 1}. ` : '- ');
          walk(el);
          parts.push('\n');
        });
        return;
      default:
        (node.elements ?? []).forEach((el: any) => walk(el));
    }
  };
  (Array.isArray(blocks) ? blocks : []).forEach((block) => walk(block));
  return parts.join('').replace(/\n+$/, '');
}

function fieldText(field: any): string {
  if (typeof field.text === 'string' && field.text !== '') return field.text;
  if (Array.isArray(field.rich_text) && field.rich_text.length > 0) return richTextToPlain(field.rich_text);
  return typeof field.value === 'string' && !field.value.startsWith('[{') ? field.value : '';
}

export interface ListContext {
  columns: ListColumn[];
  /** user id -> display name, for user and created_by columns. */
  users?: Map<string, string>;
  /** file id -> { name, permalink }, for attachment columns. */
  files?: Map<string, { name?: string; permalink?: string }>;
}

function isoOf(seconds: unknown): string | null {
  const n = typeof seconds === 'string' ? Number(seconds) : (seconds as number);
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : null;
}

/** The user IDs a record names, across all of its user-typed fields. */
export function userIdsOf(record: any, columns: ListColumn[]): string[] {
  const ids = new Set<string>();
  for (const id of [record.created_by, record.updated_by]) if (typeof id === 'string') ids.add(id);
  for (const field of record.fields ?? []) {
    const column = columns.find((c) => c.id === field.column_id);
    if (column?.type === 'user' || column?.type === 'created_by' || column?.type === 'last_edited_by') {
      for (const id of field.user ?? []) ids.add(id);
    }
  }
  return [...ids];
}

/** The file IDs of a record's attachment fields. */
export function attachmentIdsOf(record: any): string[] {
  return (record.fields ?? []).flatMap((f: any) => f.attachment ?? []);
}

function display(field: any, column: ListColumn, ctx: ListContext): ListValue {
  const nameOf = (id: string) => ctx.users?.get(id) ?? id;
  switch (column.type) {
    case 'text':
      return fieldText(field) || null;
    case 'select': {
      const labels = (field.select ?? []).map(
        (value: string) => column.options?.choices?.find((c) => c.value === value)?.label ?? value,
      );
      return column.options?.format === 'multi_select' ? labels : (labels[0] ?? null);
    }
    case 'user':
    case 'created_by':
    case 'last_edited_by': {
      const names = (field.user ?? []).map(nameOf);
      return column.type === 'user' ? names : (names[0] ?? null);
    }
    case 'created_time':
    case 'last_edited_time':
    case 'date':
    case 'timestamp':
      return isoOf((field.timestamp ?? [field.value])[0]);
    case 'link':
      return (field.link ?? []).map((l: any) => l.originalUrl ?? l.url ?? '').filter(Boolean);
    case 'message':
      return (field.message ?? []).map((m: any) => m.value ?? `${m.channel_id}:${m.ts}`);
    case 'attachment':
      return (field.attachment ?? []).map((id: string) => {
        const file = ctx.files?.get(id);
        return { id, name: file?.name ?? null, permalink: file?.permalink ?? null };
      });
    default:
      // checkbox, number, rating and anything newer: the typed member, else the raw value.
      return (field[column.type] ?? field.value ?? null) as ListValue;
  }
}

export interface ListRecordOut {
  id: string;
  title: string | null;
  created: string | null;
  created_by: string | null;
  updated: string | null;
  updated_by: string | null;
  thread_ts?: string;
  /** Replies in the record's comment thread; absent when it could not be read. */
  comment_count?: number;
  fields: ListFieldOut[];
}

/**
 * One record with every column of the list, in schema order, empty columns
 * included as null so the shape is stable. The primary column is the title.
 */
export function toRecordOut(record: any, ctx: ListContext): ListRecordOut {
  const byColumn = new Map<string, any>((record.fields ?? []).map((f: any) => [f.column_id, f]));
  const fields: ListFieldOut[] = ctx.columns.map((column) => {
    const field = byColumn.get(column.id);
    return { column: column.name, type: column.type, value: field ? display(field, column, ctx) : null };
  });
  const primary = ctx.columns.findIndex((c) => c.is_primary_column);
  const title = primary >= 0 ? fields[primary].value : null;
  return {
    id: record.id,
    title: typeof title === 'string' ? title : null,
    created: isoOf(record.date_created),
    created_by: record.created_by ? (ctx.users?.get(record.created_by) ?? record.created_by) : null,
    updated: isoOf(record.updated_timestamp),
    updated_by: record.updated_by ? (ctx.users?.get(record.updated_by) ?? record.updated_by) : null,
    thread_ts: record.thread_ts,
    fields,
  };
}

/** The value of a column as comparable strings (a multi value is several). */
function comparable(value: ListValue): string[] {
  if (value === null) return [];
  if (Array.isArray(value)) return value.flatMap(comparable);
  if (typeof value === 'object') return [];
  return [String(value)];
}

export interface ListFilter {
  column: string;
  value: string;
}

/** Parse "Column=Value" (the first = splits). */
export function parseFilter(input: string): ListFilter {
  const at = input.indexOf('=');
  if (at <= 0 || at === input.length - 1) {
    throw new InvalidInputError(`Invalid --filter "${input}": use Column=Value, e.g. --filter Severity=High`);
  }
  return { column: input.slice(0, at).trim(), value: input.slice(at + 1).trim() };
}

/** Fail early on a filter naming a column the list does not have. */
export function checkFilters(filters: ListFilter[], columns: ListColumn[]): ListFilter[] {
  return filters.map((filter) => {
    const column = columns.find((c) => c.name.toLowerCase() === filter.column.toLowerCase());
    if (!column) {
      throw new InvalidInputError(
        `The list has no column "${filter.column}". Columns: ${columns.map((c) => c.name).join(', ')}`,
      );
    }
    return { column: column.name, value: filter.value };
  });
}

/** True when every filter matches (case-insensitive equality on the printed value, any of a multi value). */
export function matchesFilters(record: ListRecordOut, filters: ListFilter[]): boolean {
  return filters.every((filter) => {
    const field = record.fields.find((f) => f.column === filter.column);
    if (!field) return false;
    const wanted = filter.value.toLowerCase();
    return comparable(field.value).some((v) => v.toLowerCase() === wanted || v.toLowerCase().replace(/^:[a-z0-9_+-]+:\s*/, '') === wanted);
  });
}

/** Text form of a value for the plain output. */
export function valueText(value: ListValue): string {
  if (value === null) return '';
  if (Array.isArray(value)) {
    return value
      .map((v) => (typeof v === 'object' && v !== null && !Array.isArray(v)
        ? `${(v as any).name ?? (v as any).id}${(v as any).permalink ? ` (${(v as any).permalink})` : ''}`
        : valueText(v)))
      .join(', ');
  }
  return String(value);
}

/** Plain-text rendering of one record. */
export function formatRecord(rec: ListRecordOut, listTitle: string | undefined): string {
  const lines: string[] = [];
  lines.push(`${rec.title ?? '(untitled)'}`);
  lines.push(`Record ${rec.id}${listTitle ? ` in "${listTitle}"` : ''}`);
  lines.push('');
  // The title is the heading; do not repeat its column.
  if (rec.comment_count !== undefined) lines.push(`Comments: ${rec.comment_count}`);
  const titleAt = rec.fields.findIndex((f) => f.value === rec.title);
  for (const [i, field] of rec.fields.entries()) {
    if (i === titleAt) continue;
    const text = valueText(field.value);
    if (text === '') continue;
    lines.push(text.includes('\n') ? `${field.column}:\n${text.replace(/^/gm, '  ')}` : `${field.column}: ${text}`);
  }
  return lines.join('\n');
}

/** One row for the items table. */
export function formatItemRow(rec: ListRecordOut, keyColumns: string[]): string {
  const cells = keyColumns.map((name) => {
    const text = valueText(rec.fields.find((f) => f.column === name)?.value ?? null);
    return text === '' ? '-' : text.replace(/\s+/g, ' ');
  });
  return `${rec.id}  ${(rec.title ?? '(untitled)').replace(/\s+/g, ' ')}${cells.length ? `  | ${cells.join(' | ')}` : ''}`;
}

// ---------------------------------------------------------------------------
// Comments. A list item's comments are the replies of a thread in the
// conversation whose ID is the list file ID with C instead of F; the thread
// root is the record's thread_ts (a Slackbot "A comment was added" message).
// ---------------------------------------------------------------------------

/** The conversation holding a list's item comments. */
export function commentChannelOf(listId: string): string {
  return `C${listId.slice(1)}`;
}

const UTC8_MS = 8 * 3600 * 1000;

/** "2026-11-24 16:07 (UTC+8)" for a Slack ts (seconds since the epoch). */
export function formatUtc8(ts: string): string {
  const d = new Date(Number.parseFloat(ts) * 1000 + UTC8_MS);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} (UTC+8)`;
}

export interface ListCommentOut {
  ts: string;
  time: string;
  time_utc8: string;
  user: string | null;
  author: string;
  text: string;
  files: Array<{ id: string; name: string | null; permalink: string | null }>;
  permalink: string;
}

/** A thread reply as a comment. The text is empty in `text` for rich or file-only comments, so blocks are read. */
export function toCommentOut(message: any, listId: string, threadTs: string, users: Map<string, string>, workspace?: string): ListCommentOut {
  const blockText = richTextToPlain(message.blocks);
  const text = (blockText || message.text || '').trim();
  const channel = commentChannelOf(listId);
  return {
    ts: message.ts,
    time: new Date(Number.parseFloat(message.ts) * 1000).toISOString(),
    time_utc8: formatUtc8(message.ts),
    user: message.user ?? null,
    author: message.user ? (users.get(message.user) ?? message.user) : (message.username ?? message.bot_id ?? 'unknown'),
    text,
    files: (message.files ?? []).filter((f: any) => f.mode !== 'tombstone').map((f: any) => ({
      id: f.id,
      name: f.name ?? f.title ?? null,
      permalink: f.permalink ?? null,
    })),
    permalink: `https://${workspace ? `${workspace}.slack.com` : 'slack.com'}/archives/${channel}/p${message.ts.replace('.', '')}?thread_ts=${threadTs}&cid=${channel}`,
  };
}

/** True for the Slackbot root of a record's comment thread. */
export function isCommentRoot(message: any, threadTs: string): boolean {
  return message.ts === threadTs;
}

export function formatComment(c: ListCommentOut): string {
  const lines = [`${c.author}  ${c.time_utc8}`];
  if (c.text) lines.push(...c.text.split('\n').map((l) => `  ${l}`));
  for (const f of c.files) lines.push(`  [file] ${f.name ?? f.id}${f.permalink ? ` (${f.permalink})` : ''}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Writing cells (lists.cells.update). Payload per cell, as the web client
// sends it: { row_id, column_id, <type>: [...] }, with text as rich_text
// blocks, select as option values, user as user IDs and link as
// [{ original_url }] (reads come back as originalUrl). An empty array clears the cell.
// ---------------------------------------------------------------------------

export interface FieldAssignment {
  column: string;
  value: string;
}

/** Parse "Column=Value"; unlike a filter the value may be empty (clears the cell). */
export function parseAssignment(input: string): FieldAssignment {
  const at = input.indexOf('=');
  if (at <= 0) throw new InvalidInputError(`Invalid --field "${input}": use Column=Value (Column= clears it)`);
  return { column: input.slice(0, at).trim(), value: input.slice(at + 1).trim() };
}

export function findColumn(columns: ListColumn[], name: string): ListColumn {
  const column = columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!column) {
    throw new InvalidInputError(`The list has no column "${name}". Columns: ${columns.map((c) => c.name).join(', ')}`);
  }
  return column;
}

const stripEmoji = (label: string) => label.replace(/^(?::[a-z0-9_+-]+:\s*)+/i, '').trim().toLowerCase();

/** Option values for one or several (comma separated) labels; a label matches with or without its emoji, or by value. */
export function resolveSelect(column: ListColumn, raw: string): string[] {
  const choices = column.options?.choices ?? [];
  const multi = column.options?.format === 'multi_select';
  const wanted = raw === '' ? [] : multi ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [raw];
  return wanted.map((item) => {
    const lower = item.toLowerCase();
    const hit = choices.find((c) => c.label.toLowerCase() === lower || stripEmoji(c.label) === lower || c.value.toLowerCase() === lower);
    if (!hit) {
      throw new InvalidInputError(
        `"${item}" is not an option of ${column.name}. Options: ${choices.map((c) => c.label).join(', ')}`,
      );
    }
    return hit.value;
  });
}

export function textBlocks(text: string): unknown[] {
  if (text === '') return [];
  return [{
    type: 'rich_text',
    elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
  }];
}

/** The cell for one assignment. `resolveUsers` turns names/handles/IDs into user IDs. */
export async function buildCell(
  rowId: string,
  column: ListColumn,
  raw: string,
  resolveUsers: (refs: string[]) => Promise<string[]>,
): Promise<Record<string, unknown>> {
  const base = { row_id: rowId, column_id: column.id };
  switch (column.type) {
    case 'text':
      return { ...base, rich_text: textBlocks(raw) };
    case 'select':
      return { ...base, select: resolveSelect(column, raw) };
    case 'user': {
      const refs = raw === '' ? [] : raw.split(',').map((s) => s.trim()).filter(Boolean);
      return { ...base, user: await resolveUsers(refs) };
    }
    case 'link': {
      if (raw !== '' && !/^https?:\/\/\S+$/i.test(raw)) {
        throw new InvalidInputError(`${column.name} takes an http(s) URL, got "${raw}"`);
      }
      return { ...base, link: raw === '' ? [] : [{ original_url: raw }] };
    }
    default:
      throw new InvalidInputError(
        `Cannot set ${column.name}: columns of type ${column.type} are not supported (text, select, user and link are)`,
      );
  }
}
