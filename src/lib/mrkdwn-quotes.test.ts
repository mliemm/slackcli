import { describe, expect, it } from 'bun:test';
import { listBlocksFor, parseMrkdwn } from './mrkdwn';

function blockElements(text: string) {
  return parseMrkdwn(text)[0].elements;
}

describe('parseMrkdwn quotes', () => {
  it('turns "> " lines into one rich_text_quote', () => {
    expect(blockElements('Hi\n> quoted one\n> quoted two')).toEqual([
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Hi' }] },
      { type: 'rich_text_quote', elements: [{ type: 'text', text: 'quoted one\nquoted two' }] },
    ]);
  });

  it('accepts ">" without a space and keeps inline styles inside the quote', () => {
    expect(blockElements('>*bold* <@U123>')).toEqual([
      { type: 'rich_text_quote', elements: [
        { type: 'text', text: 'bold', style: { bold: true } },
        { type: 'text', text: ' ' },
        { type: 'user', user_id: 'U123' },
      ] },
    ]);
  });

  it('puts a numbered list inside a quote as a bordered list, between quote sections', () => {
    expect(blockElements('Intro\n\n> Title\n> 1. one\n> 2. two\n> After')).toEqual([
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Intro' }] },
      { type: 'rich_text_quote', elements: [{ type: 'text', text: 'Title' }] },
      { type: 'rich_text_list', style: 'ordered', indent: 0, border: 1, elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] },
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
      ] },
      { type: 'rich_text_quote', elements: [{ type: 'text', text: 'After' }] },
    ]);
  });

  it('starts a quoted list at 1 after an unquoted list, as in a bilingual reply', () => {
    const lists = blockElements('1. a\n2. b\nEnd\n\n> 1. x\n> 2. y').filter((el) => el.type === 'rich_text_list');
    expect(lists).toHaveLength(2);
    expect(lists[0]).not.toHaveProperty('border');
    expect(lists[0]).not.toHaveProperty('offset');
    expect(lists[1]).toMatchObject({ border: 1 });
    expect(lists[1]).not.toHaveProperty('offset');
  });

  it('does not merge a quoted list into an unquoted list right before it', () => {
    const lists = blockElements('- a\n> - b').filter((el) => el.type === 'rich_text_list');
    expect(lists).toHaveLength(2);
    expect(lists[1]).toMatchObject({ border: 1 });
  });

  it('leaves a ">" inside a line, "&gt;" and mention tokens as text', () => {
    expect(blockElements('a > b\n&gt; c')).toEqual([
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'a > b\n&gt; c' }] },
    ]);
  });

  it('sends blocks for a message whose only structure is a quote', () => {
    expect(listBlocksFor('> only a quote')).toBeDefined();
    expect(listBlocksFor('no quote here')).toBeUndefined();
  });
});
