import { describe, expect, it } from 'bun:test';
import { parseFilter, parseListTarget, richTextToPlain, valueText } from './lists.ts';

describe('parseListTarget', () => {
  it('reads the list and record from a link', () => {
    expect(parseListTarget('https://acme.slack.com/lists/T0123456789/F0123456789?record_id=Rec0123456789'))
      .toEqual({ listId: 'F0123456789', recordId: 'Rec0123456789', workspace: 'acme' });
  });

  it('accepts a bare ID, a Slack-wrapped link and --record', () => {
    expect(parseListTarget('F0123456789', 'Rec0123456789')).toMatchObject({ listId: 'F0123456789', recordId: 'Rec0123456789' });
    expect(parseListTarget('<https://acme.slack.com/lists/T0123456789/F0123456789>').listId).toBe('F0123456789');
  });

  it('rejects things that are not lists or records', () => {
    expect(() => parseListTarget('https://acme.slack.com/archives/C0123456789')).toThrow('No list ID');
    expect(() => parseListTarget('C0123456789')).toThrow();
    expect(() => parseListTarget('F0123456789', 'nope')).toThrow('not a record ID');
  });
});

describe('richTextToPlain', () => {
  it('flattens sections, links, mentions and lists', () => {
    const blocks = [{
      type: 'rich_text',
      elements: [
        { type: 'rich_text_section', elements: [
          { type: 'text', text: 'See ' }, { type: 'link', url: 'https://x.test' }, { type: 'text', text: ' ' },
          { type: 'user', user_id: 'U0123456789' }, { type: 'emoji', name: 'tada' },
        ] },
        { type: 'rich_text_list', style: 'ordered', elements: [
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] },
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
        ] },
      ],
    }];
    expect(richTextToPlain(blocks)).toBe('See https://x.test <@U0123456789>:tada:1. one\n2. two');
  });
});

describe('filters and values', () => {
  it('parses Column=Value and rejects the rest', () => {
    expect(parseFilter('Severity=High')).toEqual({ column: 'Severity', value: 'High' });
    expect(() => parseFilter('Severity')).toThrow();
    expect(() => parseFilter('=x')).toThrow();
  });

  it('renders null and lists as text', () => {
    expect(valueText(null)).toBe('');
    expect(valueText(['a', 'b'])).toBe('a, b');
  });
});
