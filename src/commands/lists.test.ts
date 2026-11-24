// lists read / lists items, in process. The client is a real SlackClient whose
// transport is replaced, so the auth guard and the Slack calls made are checked
// at the one seam every call goes through. The data is a redacted copy of a
// live list (src/lib/fixtures/slack-list-feedback.json).
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import * as authLib from '../lib/auth.ts';
import { SlackClient } from '../lib/slack-client.ts';
import type { WorkspaceConfig } from '../types/index.ts';
import fixture from '../lib/fixtures/slack-list-feedback.json';
import { createListsCommand } from './lists.ts';

const BROWSER: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  workspace_url: 'https://acme.slack.com',
  profile: 'acme',
  auth_type: 'browser',
  xoxd_token: 'xoxd-fake',
  xoxc_token: 'xoxc-fake',
};

const STANDARD: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  profile: 'acme',
  auth_type: 'standard',
  token: 'xoxb-fake',
  token_type: 'bot',
};

const USERS = fixture.users as Record<string, string>;
const LIST_URL = 'https://acme.slack.com/lists/T0123456789/F0123456789';

type Call = { method: string; params: Record<string, any> };
let calls: Call[];
let stdout: string;
let stderr: string;
// Pages for lists.records.list, keyed by the cursor sent ('' for the first).
let pages: Record<string, { records: any[]; next?: string }>;

function answer(method: string, params: Record<string, any>): any {
  if (method === 'lists.records.info') {
    const record = fixture.records.find((r) => r.id === params.id);
    return record
      ? { ok: true, list: fixture.list, record, subtasks: [] }
      : { ok: false, error: 'record_not_found' };
  }
  if (method === 'files.info') {
    if (params.file === 'F0123456789') return { ok: true, file: fixture.list };
    return { ok: true, file: { id: params.file, name: `${params.file}.png`, permalink: `https://acme.slack.com/files/U1/${params.file}/x.png` } };
  }
  if (method === 'users.info') {
    return { ok: true, user: { id: params.user, real_name: USERS[params.user] } };
  }
  if (method === 'lists.records.list') {
    const page = pages[params.cursor ?? ''];
    return { ok: true, records: page.records, response_metadata: { next_cursor: page.next ?? '' } };
  }
  throw new Error(`unexpected ${method}`);
}

async function run(argv: string[], config: WorkspaceConfig = BROWSER): Promise<void> {
  const client = new SlackClient(config);
  spyOn(client, 'request').mockImplementation(async (method: string, params: Record<string, any> = {}) => {
    calls.push({ method, params });
    const response = answer(method, params);
    if (response.ok === false) throw new Error(`Slack API error: ${response.error}`);
    return response;
  });
  spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(client);
  await createListsCommand().parseAsync(argv, { from: 'user' });
}

async function runJson(argv: string[]): Promise<any> {
  await run([...argv, '--json']);
  expect(process.exitCode ?? 0).toBe(0);
  return JSON.parse(stdout);
}

const field = (record: any, column: string) => record.fields.find((f: any) => f.column === column)?.value;

describe('lists', () => {
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    calls = [];
    stdout = '';
    stderr = '';
    pages = {
      '': { records: [fixture.records[0], fixture.records[1]], next: 'CUR2' },
      CUR2: { records: [fixture.records[2]] },
    };
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = savedExitCode ?? 0;
  });

  describe('read', () => {
    it('prints the columns by name with labels and names, from a link', async () => {
      const out = await runJson(['read', `${LIST_URL}?record_id=Rec0000000002`]);

      expect(calls[0]).toEqual({ method: 'lists.records.info', params: { list_id: 'F0123456789', id: 'Rec0000000002' } });
      expect(out.list).toEqual({ id: 'F0123456789', title: 'Feedback tracker' });
      const rec = out.record;
      expect(rec.title).toBe('Sample title full');
      expect(field(rec, 'Details')).toBe('Sample details for full. Second sentence.');
      expect(field(rec, 'Type')).toBe(':bug: Bug');
      expect(field(rec, 'Severity')).toBe('Medium');
      expect(field(rec, 'Status')).toBe('Done');
      expect(field(rec, 'Environment')).toEqual(['Production']);
      expect(field(rec, 'Reporter')).toBe('Carol Example');
      expect(field(rec, 'Assignee')).toEqual(['Bob Example']);
      expect(field(rec, 'Jira')).toEqual(['https://acme.atlassian.net/browse/F22-1']);
      expect(field(rec, 'Message')).toEqual(['https://acme.slack.com/archives/C0123456789/p1700000000000100']);
      expect(field(rec, 'Date submitted')).toMatch(/^20\d\d-\d\d-\d\dT.*Z$/);
      expect(rec.created_by).toBe('Carol Example');
    });

    it('takes a list ID with --record, and resolves attachments to file names', async () => {
      const out = await runJson(['read', 'F0123456789', '--record', 'Rec0000000003']);

      expect(field(out.record, 'Attachments')).toEqual([
        { id: 'F0000000001', name: 'F0000000001.png', permalink: 'https://acme.slack.com/files/U1/F0000000001/x.png' },
      ]);
      expect(calls.map((c) => c.method)).toContain('files.info');
    });

    it('prints plain text without --json', async () => {
      await run(['read', `${LIST_URL}?record_id=Rec0000000001`]);

      expect(process.exitCode ?? 0).toBe(0);
      expect(stdout).toContain('Sample title plain');
      expect(stdout).toContain('Record Rec0000000001 in "Feedback tracker"');
      expect(stdout).toContain('Status: In progress');
      expect(stdout).toContain('Reporter: Alice Example');
      expect(stdout).not.toContain('OptOZICLBAO');
    });

    it('lets --record win over the link', async () => {
      const out = await runJson(['read', `${LIST_URL}?record_id=Rec0000000001`, '--record', 'Rec0000000002']);
      expect(out.record.id).toBe('Rec0000000002');
    });

    it('needs a record', async () => {
      await run(['read', 'F0123456789', '--json']);
      expect(process.exitCode).toBe(1);
      expect(calls).toEqual([]);
      expect(stderr).toContain('record');
    });

    it('rejects a standard token before calling Slack', async () => {
      await run(['read', 'F0123456789', '--record', 'Rec0000000001', '--json'], STANDARD);
      expect(process.exitCode).toBe(1);
      expect(calls).toEqual([]);
      expect(stderr).toContain('browser authentication');
    });

    it('applies --fields to the record', async () => {
      const out = await runJson(['read', 'F0123456789', '--record', 'Rec0000000001', '--fields', 'title']);
      expect(out).toEqual({ list: { id: 'F0123456789', title: 'Feedback tracker' }, record: { title: 'Sample title plain' } });
    });

    it('reports a missing record as an error', async () => {
      await run(['read', 'F0123456789', '--record', 'Rec0000000999', '--json']);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain('record_not_found');
    });
  });

  describe('items', () => {
    it('prints one row per item with the key columns', async () => {
      await run(['items', 'F0123456789']);

      expect(process.exitCode ?? 0).toBe(0);
      const rows = stdout.trim().split('\n').filter((l) => l.startsWith('Rec'));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toBe('Rec0000000001  Sample title plain  | :bug: Bug | Medium | In progress | -');
      expect(rows[1]).toContain('Bob Example');
      expect(stdout).toContain('Next page: --cursor CUR2');
      expect(calls.filter((c) => c.method === 'lists.records.list')[0].params).toEqual({ list_id: 'F0123456789', limit: 20 });
    });

    it('returns every column under --json, with next_cursor', async () => {
      const out = await runJson(['items', LIST_URL, '--limit', '2']);

      expect(out.count).toBe(2);
      expect(out.next_cursor).toBe('CUR2');
      expect(out.list.title).toBe('Feedback tracker');
      expect(field(out.items[0], 'Status')).toBe('In progress');
      expect(calls.find((c) => c.method === 'lists.records.list')!.params.limit).toBe(2);
    });

    it('continues from --cursor and omits next_cursor on the last page', async () => {
      const out = await runJson(['items', 'F0123456789', '--cursor', 'CUR2']);

      expect(out.items.map((i: any) => i.id)).toEqual(['Rec0000000003']);
      expect('next_cursor' in out).toBe(false);
      expect(calls.find((c) => c.method === 'lists.records.list')!.params.cursor).toBe('CUR2');
    });

    it('filters by --status across pages, case-insensitively', async () => {
      const out = await runJson(['items', 'F0123456789', '--status', 'new']);

      expect(out.items.map((i: any) => i.id)).toEqual(['Rec0000000003']);
      const pagesRead = calls.filter((c) => c.method === 'lists.records.list');
      expect(pagesRead).toHaveLength(2);
      expect(pagesRead[0].params.limit).toBe(20);
    });

    it('filters by --filter Column=Value, matching a label without its emoji', async () => {
      const out = await runJson(['items', 'F0123456789', '--filter', 'Type=Bug', '--filter', 'Severity=Medium']);
      expect(out.items.map((i: any) => i.id)).toEqual(['Rec0000000001', 'Rec0000000002']);
    });

    it('fails on an unknown filter column before listing records', async () => {
      await run(['items', 'F0123456789', '--filter', 'Nope=x', '--json']);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain('has no column');
      expect(calls.some((c) => c.method === 'lists.records.list')).toBe(false);
    });

    it('rejects a bad limit and a malformed filter', async () => {
      await run(['items', 'F0123456789', '--limit', '0', '--json']);
      expect(process.exitCode).toBe(1);
      expect(calls).toEqual([]);

      process.exitCode = 0;
      await run(['items', 'F0123456789', '--filter', 'novalue', '--json']);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain('Column=Value');
    });

    it('prints nothing on stdout when the list is empty', async () => {
      pages = { '': { records: [] } };
      await run(['items', 'F0123456789']);
      expect(stdout).toBe('');
      expect(stderr).toContain('No items found');
    });
  });
});
