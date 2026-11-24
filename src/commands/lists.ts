import { Command } from 'commander';
import ora from 'ora';
import { getAuthenticatedClient } from '../lib/auth.ts';
import { success, warning, writeJson, writeText } from '../lib/formatter.ts';
import { buildPreview, DRY_RUN_DESCRIPTION, DRY_RUN_FLAG, emitDryRun } from '../lib/dry-run.ts';
import { resolveMessageText } from '../lib/message-input.ts';
import { resolveIdentifier } from '../lib/name-resolver.ts';
import { withMentions } from './messages.ts';
import { applyFields, fieldsOption, FIELDS_DESCRIPTION, FIELDS_FLAG } from '../lib/json-fields.ts';
import { describeCommand, type CommandHelp } from '../lib/help.ts';
import { failCommand } from '../lib/command-errors.ts';
import { InvalidInputError, NotFoundError } from '../lib/cli-errors.ts';
import { workspaceMismatchWarning } from '../lib/slack-url-parser.ts';
import type { SlackClient } from '../lib/slack-client.ts';
import {
  attachmentIdsOf,
  buildCell,
  checkFilters,
  commentChannelOf,
  findColumn,
  formatComment,
  isCommentRoot,
  parseAssignment,
  toCommentOut,
  formatItemRow,
  formatRecord,
  matchesFilters,
  parseFilter,
  parseListTarget,
  toRecordOut,
  userIdsOf,
  valueText,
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
      'comment_count is the number of replies in the record\'s comment thread (see "lists comments"); ' +
        'thread_ts is the ts of that thread.',
    ],
  },
  comments: {
    summary: 'Read the comments on a list record',
    fields: 'each item of comments',
    browserOnly: true,
    description:
      'Print the comments on one list item, oldest first: author, time (UTC+8), text and attached file ' +
      'names. The "A comment was added" Slackbot root of the thread is skipped.',
    examples: [
      'slackcli lists comments "https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789"',
      'slackcli lists comments F0123456789 --record Rec0123456789 --json',
    ],
    json:
      '{ list: { id, title }, record_id, thread_ts, comment_count, comments: [{ ts, time, time_utc8, user, author, ' +
      'text, files: [{ id, name, permalink }], permalink }] }.',
    notes: [
      LIST_ARG_NOTE,
      'The record comes from the link\'s record_id, or --record, which wins. One of them is required.',
      'Comments are the replies of a thread in the conversation whose ID is the list ID with C for F.',
    ],
  },
  comment: {
    summary: 'Add a comment to a list record',
    browserOnly: true,
    dryRun: true,
    description:
      'Add a comment to one list item. By default it creates an unsent draft in the item\'s comment thread, ' +
      'for a human to review and send in Slack. With --send it posts the comment at once.',
    examples: [
      'slackcli lists comment F0123456789 --record Rec0123456789 --message "Fixed in v2.39.5"',
      'slackcli lists comment "https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789" --message-file ./note.md',
      'slackcli lists comment F0123456789 --record Rec0123456789 --message "Done" --send',
      'slackcli lists comment F0123456789 --record Rec0123456789 --message "Note" --json',
    ],
    json: '{ channel_id, thread_ts, draft_id } for a draft, { channel_id, thread_ts, ts } with --send.',
    notes: [
      LIST_ARG_NOTE,
      'Give --message or --message-file (- reads standard input). The text goes through the same ' +
        'conversion as "messages draft" and "messages send": @mentions, links, lists and code.',
      'Every record has a comment thread, so the first comment on an item works like any other.',
    ],
  },
  set: {
    summary: 'Set field values on a list record',
    browserOnly: true,
    dryRun: true,
    description:
      'Change columns of one list item by column name: a link (URL), text, a select (option label, ' +
      'with or without its emoji; several comma separated for a multi select) or a user (@handle, ' +
      'name or user ID; several comma separated). An empty value (Column=) clears the cell.',
    examples: [
      'slackcli lists set F0123456789 --record Rec0123456789 --field "Jira=https://acme.atlassian.net/browse/F22-1"',
      'slackcli lists set "https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789" --field "Status=In progress" --field "Assignee=@alice"',
      'slackcli lists set F0123456789 --record Rec0123456789 --field "Version=v2.39.5" --dry-run',
      'slackcli lists set F0123456789 --record Rec0123456789 --field "Jira=" --json',
    ],
    json: '{ list: { id, title }, record_id, changes: [{ column, before, after }] }.',
    notes: [
      LIST_ARG_NOTE,
      '--field Column=Value is repeatable and the column is matched case-insensitively. The first = splits.',
      'Link columns take a plain URL (no display text). An option that does not exist is an error listing ' +
        'the valid options. Other column types (dates, numbers, checkboxes, attachments) are not supported.',
      'All fields are checked before anything is written, then sent in one call. The result shows each ' +
        'value before and after, read back from Slack.',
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

// The replies in a record's comment thread, or undefined when they cannot be read.
async function countComments(client: SlackClient, listId: string, threadTs: string | undefined): Promise<number | undefined> {
  if (!threadTs) return undefined;
  try {
    const response = await client.getConversationReplies(commentChannelOf(listId), threadTs, { limit: 1 });
    const root = (response.messages ?? []).find((m: any) => m.ts === threadTs);
    return root?.reply_count ?? 0;
  } catch {
    return undefined;
  }
}

// The target of a record command: a list and a record, from the link or --record.
function recordTarget(listArg: string, options: { record?: string }) {
  const target = parseListTarget(listArg, options.record);
  if (!target.recordId) {
    throw new InvalidInputError('Give a record: a link with ?record_id=Rec... or --record Rec...');
  }
  return { ...target, recordId: target.recordId };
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
        out.comment_count = await countComments(client, target.listId, record.thread_ts);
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

  describeCommand(lists.command('comments'), HELP.comments)
    .argument('<list>', 'List ID or list link')
    .option('--record <id>', 'Record ID (Rec...); overrides the link\'s record_id')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (listArg, options) => {
      const spinner = ora('Fetching comments...').start();
      try {
        const fields = fieldsOption(options);
        const target = recordTarget(listArg, options);
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);

        const { record, list } = await client.getListRecord(target.listId, target.recordId);
        if (!record) throw new NotFoundError(`Record ${target.recordId} not found in list ${target.listId}`);
        const threadTs: string | undefined = record.thread_ts;
        const messages: any[] = [];
        if (threadTs) {
          let cursor: string | undefined;
          do {
            const page = await client.getConversationReplies(commentChannelOf(target.listId), threadTs, { cursor, limit: 200 });
            messages.push(...(page.messages ?? []));
            cursor = page.response_metadata?.next_cursor || undefined;
          } while (cursor);
        }
        const replies = messages.filter((m) => !isCommentRoot(m, threadTs ?? ''));
        const users = await nameUsers(client, [...new Set(replies.map((m) => m.user).filter(Boolean))]);
        const comments = replies
          .sort((a, b) => Number(a.ts) - Number(b.ts))
          .map((m) => toCommentOut(m, target.listId, threadTs!, users, client.workspaceHost));
        spinner.succeed(comments.length === 0 ? 'No comments' : `Found ${comments.length} comments`);

        if (options.json) {
          writeJson(applyFields('lists comments', {
            list: { id: target.listId, title: list?.title },
            record_id: target.recordId,
            thread_ts: threadTs ?? null,
            comment_count: comments.length,
            comments,
          }, fields));
          return;
        }
        if (comments.length > 0) writeText('\n' + comments.map(formatComment).join('\n\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read comments' });
      }
    });

  describeCommand(lists.command('comment'), HELP.comment)
    .argument('<list>', 'List ID or list link')
    .option('--record <id>', 'Record ID (Rec...); overrides the link\'s record_id')
    .option('--message <text>', 'Comment text')
    .option('--message-file <path>', 'Read the comment text from a UTF-8 file, or stdin with -')
    .option('--send', 'Post the comment now instead of creating a draft', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (listArg, options) => {
      const spinner = ora(options.send ? 'Sending comment...' : 'Creating draft...').start();
      try {
        const target = recordTarget(listArg, options);
        if (options.message !== undefined && options.messageFile !== undefined) {
          throw new InvalidInputError('Give --message or --message-file, not both');
        }
        let message = await resolveMessageText(options);
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);
        const { record } = await client.getListRecord(target.listId, target.recordId);
        if (!record) throw new NotFoundError(`Record ${target.recordId} not found in list ${target.listId}`);
        if (!record.thread_ts) {
          throw new InvalidInputError('This record has no comment thread yet; add the first comment in Slack.');
        }
        const channel = commentChannelOf(target.listId);
        message = await withMentions(client, message, spinner);

        if (options.dryRun) {
          spinner.stop();
          emitDryRun(
            await buildPreview(client, options.send ? 'post list comment' : 'create list comment draft',
              { kind: 'channel', id: channel }, { thread_ts: record.thread_ts, text: message }),
            options.json,
          );
          return;
        }

        if (options.send) {
          const response = await client.postMessage(channel, message, { thread_ts: record.thread_ts });
          spinner.succeed('Comment sent successfully!');
          if (options.json) writeJson({ channel_id: channel, thread_ts: record.thread_ts, ts: response.ts });
          else success(`Comment timestamp: ${response.ts}`);
          return;
        }
        const response = await client.createDraft(channel, message, { thread_ts: record.thread_ts });
        spinner.succeed('Draft created successfully!');
        if (options.json) {
          writeJson({ channel_id: channel, thread_ts: record.thread_ts, draft_id: response.draft.id });
        } else {
          success(`Draft ID: ${response.draft.id} (review and send it in Slack, or "messages send-draft")`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to add comment' });
      }
    });

  describeCommand(lists.command('set'), HELP.set)
    .argument('<list>', 'List ID or list link')
    .option('--record <id>', 'Record ID (Rec...); overrides the link\'s record_id')
    .option('--field <Column=Value>', 'Column and its new value (repeatable; Column= clears it)',
      (value: string, previous: string[] = []) => [...previous, value])
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (listArg, options) => {
      const spinner = ora('Reading record...').start();
      try {
        const target = recordTarget(listArg, options);
        const assignments = (options.field ?? []).map(parseAssignment);
        if (assignments.length === 0) throw new InvalidInputError('Give at least one --field Column=Value');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);

        const info = await client.getListRecord(target.listId, target.recordId);
        if (!info.record) throw new NotFoundError(`Record ${target.recordId} not found in list ${target.listId}`);
        const columns = columnsOf(info.list);
        const view = async (record: any) => {
          const users = await nameUsers(client, userIdsOf(record, columns));
          return toRecordOut(record, { columns, users });
        };
        const before = await view(info.record);

        const resolveUsers = async (refs: string[]) => {
          const ids: string[] = [];
          for (const ref of refs) {
            const handle = /^[UW][A-Z0-9]{6,}$/.test(ref) || ref.startsWith('@') || ref.includes('@') ? ref : `@${ref}`;
            ids.push(await resolveIdentifier(client, handle, handle, 'user', '--field'));
          }
          return ids;
        };
        const cells = [];
        const picked: Array<{ column: string }> = [];
        for (const a of assignments) {
          const column = findColumn(columns, a.column);
          if (column.is_primary_column) throw new InvalidInputError(`${column.name} is the item title; set it in Slack`);
          cells.push(await buildCell(target.recordId, column, a.value, resolveUsers));
          picked.push({ column: column.name });
        }

        if (options.dryRun) {
          spinner.stop();
          emitDryRun(
            await buildPreview(client, 'set list fields', { kind: 'list_record', id: target.recordId },
              { list_id: target.listId, cells }),
            options.json,
          );
          return;
        }

        spinner.text = 'Updating record...';
        await client.updateListCells(target.listId, cells);
        spinner.text = 'Reading back...';
        const after = await view((await client.getListRecord(target.listId, target.recordId)).record);
        const valueOf = (rec: ListRecordOut, column: string) => rec.fields.find((f) => f.column === column)?.value ?? null;
        const changes = picked.map(({ column }) => ({ column, before: valueOf(before, column), after: valueOf(after, column) }));
        spinner.succeed(`Updated ${before.title ?? target.recordId}`);

        if (options.json) {
          writeJson({ list: { id: target.listId, title: info.list?.title }, record_id: target.recordId, changes });
          return;
        }
        writeText('\n' + changes.map((c) => `${c.column}: ${valueText(c.before) || '(empty)'} -> ${valueText(c.after) || '(empty)'}`).join('\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to set fields' });
      }
    });

  return lists;
}
