import { Command } from 'commander';
import ora from 'ora';
import { getAuthenticatedClient } from '../lib/auth.ts';
import { warning, writeJson, writeText } from '../lib/formatter.ts';
import { applyFields, fieldsOption, FIELDS_DESCRIPTION, FIELDS_FLAG } from '../lib/json-fields.ts';
import { describeCommand, type CommandHelp } from '../lib/help.ts';
import { failCommand } from '../lib/command-errors.ts';
import { InvalidInputError, NotFoundError } from '../lib/cli-errors.ts';
import { workspaceMismatchWarning } from '../lib/slack-url-parser.ts';
import type { SlackClient } from '../lib/slack-client.ts';
import {
  attachmentIdsOf,
  checkFilters,
  formatItemRow,
  formatRecord,
  matchesFilters,
  parseFilter,
  parseListTarget,
  toRecordOut,
  userIdsOf,
  type ListColumn,
  type ListContext,
  type ListFilter,
  type ListRecordOut,
} from '../lib/lists.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// With a filter, pages are scanned client-side; stop after this many records.
const MAX_SCAN_RECORDS = 1000;
const MIN_SCAN_PAGE = 10;

const LIST_ARG_NOTE =
  '<list> is a list ID (F...) or a list link (https://acme.slack.com/lists/T0123456789/F0123456789). ' +
  'Lists need browser session tokens.';

// --help content, kept apart from the command chains below (#324).
const HELP = {
  group: {
    summary: 'Read Slack Lists and their items',
    description:
      'Read a Slack List: one record with every column by name (select options as their labels, ' +
      'users as names), or the list\'s items one row each. Read only.',
  },
  read: {
    summary: 'Read one list record',
    fields: 'the record',
    browserOnly: true,
    description:
      'Print one list item with each column by name. Rich text is plain text, select options show ' +
      'their label, users show their name, dates are ISO 8601 UTC, attachments show file name and link.',
    examples: [
      'slackcli lists read "https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789"',
      'slackcli lists read F0123456789 --record Rec0123456789',
      'slackcli lists read F0123456789 --record Rec0123456789 --json',
    ],
    json:
      '{ list: { id, title }, record: { id, title, created, created_by, updated, updated_by, thread_ts, ' +
      'fields: [{ column, type, value }] } }.',
    notes: [
      LIST_ARG_NOTE,
      'The record comes from the link\'s record_id, or --record, which wins. One of them is required.',
      'The record\'s comment count and comments are not available; thread_ts is the ts of its comment thread.',
    ],
  },
  items: {
    summary: 'List the items of a list',
    fields: 'each item of items',
    browserOnly: true,
    description:
      'Print the items of a list, one row each: record ID, title and the key columns. Pages through ' +
      'the list with --cursor; --filter keeps only matching items.',
    examples: [
      'slackcli lists items F0123456789',
      'slackcli lists items https://acme.slack.com/lists/T0123456789/F0123456789 --limit 50',
      'slackcli lists items F0123456789 --cursor <next_cursor>',
      'slackcli lists items F0123456789 --status New --filter Severity=High',
      'slackcli lists items F0123456789 --json',
    ],
    json:
      '{ list: { id, title }, count, items: [record, ...], next_cursor? }, each item shaped like ' +
      '"lists read" record. next_cursor is absent on the last page.',
    notes: [
      LIST_ARG_NOTE,
      '--limit must be 1-100 (default 20). Slack returns items in its own order, newest first.',
      '--filter Column=Value (repeatable) and --status Value (same as --filter Status=Value) match the ' +
        'printed value case-insensitively; a column with several values matches any of them. Filtering ' +
        'scans pages (up to 1000 items) until --limit items match, so a filtered result can hold up to ' +
        'one page more than --limit, and --cursor continues after the last page scanned.',
      'The text table shows the columns Type, Severity, Status and Assignee when the list has them. ' +
        '--json carries every column.',
    ],
  },
} satisfies Record<string, CommandHelp>;

const KEY_COLUMNS = ['Type', 'Severity', 'Status', 'Assignee'];

async function nameUsers(client: SlackClient, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const response = await client.getUsersInfo(ids);
  for (const user of response.users ?? []) {
    names.set(user.id, user.real_name || user.profile?.display_name || user.name || user.id);
  }
  return names;
}

async function nameFiles(client: SlackClient, ids: string[]): Promise<Map<string, { name?: string; permalink?: string }>> {
  const files = new Map<string, { name?: string; permalink?: string }>();
  await Promise.all(ids.map(async (id) => {
    try {
      const info = await client.getFileInfo(id);
      files.set(id, { name: info.file?.name ?? info.file?.title, permalink: info.file?.permalink });
    } catch {
      // A file we cannot see stays an ID.
    }
  }));
  return files;
}

function columnsOf(file: any): ListColumn[] {
  return (file?.list_metadata?.schema ?? []) as ListColumn[];
}

function warnOnWorkspaceMismatch(client: SlackClient, workspace: string | undefined): void {
  const message = workspaceMismatchWarning(workspace, client.workspaceHost);
  if (message) warning(message);
}

export function createListsCommand(): Command {
  const lists = describeCommand(new Command('lists'), HELP.group);

  describeCommand(lists.command('read'), HELP.read)
    .argument('<list>', 'List ID or list link')
    .option('--record <id>', 'Record ID (Rec...); overrides the link\'s record_id')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (listArg, options) => {
      const spinner = ora('Fetching list record...').start();
      try {
        const fields = fieldsOption(options);
        const target = parseListTarget(listArg, options.record);
        if (!target.recordId) {
          throw new InvalidInputError('Give a record: a link with ?record_id=Rec... or --record Rec...');
        }
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);

        const response = await client.getListRecord(target.listId, target.recordId);
        const record = response.record;
        if (!record) throw new NotFoundError(`Record ${target.recordId} not found in list ${target.listId}`);
        const columns = columnsOf(response.list);
        spinner.text = 'Resolving users and attachments...';
        const [users, files] = await Promise.all([
          nameUsers(client, userIdsOf(record, columns)),
          nameFiles(client, attachmentIdsOf(record)),
        ]);
        const out = toRecordOut(record, { columns, users, files });
        const listInfo = { id: target.listId, title: response.list?.title };
        spinner.succeed(`${listInfo.title ?? 'List'}: ${out.title ?? record.id}`);

        if (options.json) {
          writeJson(applyFields('lists read', { list: listInfo, record: out }, fields));
          return;
        }
        writeText('\n' + formatRecord(out, listInfo.title));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read list record' });
      }
    });

  describeCommand(lists.command('items'), HELP.items)
    .argument('<list>', 'List ID or list link')
    .option('--limit <number>', 'Number of items to return', String(DEFAULT_LIMIT))
    .option('--cursor <cursor>', 'Cursor from a previous page\'s next_cursor')
    .option('--status <value>', 'Only items whose Status column equals this value')
    .option('--filter <Column=Value>', 'Only items whose column equals the value (repeatable)',
      (value: string, previous: string[] = []) => [...previous, value])
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (listArg, options) => {
      const spinner = ora('Fetching list items...').start();
      try {
        const fields = fieldsOption(options);
        const limit = Number.parseInt(options.limit, 10);
        if (Number.isNaN(limit) || limit < 1 || limit > MAX_LIMIT) {
          throw new InvalidInputError(`Limit must be a number between 1 and ${MAX_LIMIT}`);
        }
        const target = parseListTarget(listArg);
        const rawFilters: ListFilter[] = (options.filter ?? []).map(parseFilter);
        if (options.status !== undefined) rawFilters.push({ column: 'Status', value: options.status });

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);

        const fileInfo = await client.getFileInfo(target.listId);
        const columns = columnsOf(fileInfo.file);
        if (columns.length === 0) {
          throw new NotFoundError(`${target.listId} is not a list, or its columns are not visible to you`);
        }
        const filters = checkFilters(rawFilters, columns);

        const items: ListRecordOut[] = [];
        let cursor: string | undefined = options.cursor;
        let next: string | undefined;
        const users = new Map<string, string>();
        const pageSize = filters.length > 0 ? Math.max(limit, MIN_SCAN_PAGE) : limit;
        const pages = filters.length > 0 ? Math.ceil(MAX_SCAN_RECORDS / pageSize) : 1;
        for (let page = 0; page < pages; page++) {
          spinner.text = page === 0 ? 'Fetching list items...' : `Fetching list items (page ${page + 1})...`;
          const response = await client.listRecords(target.listId, {
            limit: pageSize,
            cursor,
          });
          const records: any[] = response.records ?? [];
          const missing = [...new Set(records.flatMap((r) => userIdsOf(r, columns)))].filter((id) => !users.has(id));
          for (const [id, name] of await nameUsers(client, missing)) users.set(id, name);
          const ctx: ListContext = { columns, users };
          for (const record of records) {
            const out = toRecordOut(record, ctx);
            if (matchesFilters(out, filters)) items.push(out);
          }
          next = response.response_metadata?.next_cursor || undefined;
          cursor = next;
          if (!next || items.length >= limit) break;
        }
        const shown = filters.length > 0 ? items : items.slice(0, limit);

        const listInfo = { id: target.listId, title: fileInfo.file?.title };
        spinner.succeed(shown.length === 0 ? 'No items found' : `Found ${shown.length} items`);

        if (options.json) {
          writeJson(applyFields('lists items', {
            list: listInfo,
            count: shown.length,
            items: shown,
            ...(next ? { next_cursor: next } : {}),
          }, fields));
          return;
        }
        if (shown.length === 0 && !next) return;
        const keys = KEY_COLUMNS.filter((name) => columns.some((c) => c.name === name));
        const lines = shown.map((item) => formatItemRow(item, keys));
        if (next) lines.push('', `Next page: --cursor ${next}`);
        writeText('\n' + lines.join('\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to list items' });
      }
    });

  return lists;
}
