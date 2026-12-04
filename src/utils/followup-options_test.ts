import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFollowUpOptions } from './followup-options.ts'

test('parses 1-3 OPTION directives, strips quotes/backticks, deduplicates, and caps at 3', () => {
  assert.deepEqual(
    parseFollowUpOptions('Done with the refactor.\n\nOPTION: Run the test suite\nOPTION: "Review the diff"\nOPTION: `Commit changes`'),
    {
      text: 'Done with the refactor.',
      options: ['Run the test suite', 'Review the diff', 'Commit changes'],
    },
  )

  assert.deepEqual(
    parseFollowUpOptions("  OPTION: 'First'\r\nOPTION: First\r\nOPTION: Second\r\nOPTION: Third\r\nOPTION: Fourth"),
    {
      text: '',
      options: ['First', 'Second', 'Third'],
    },
  )

  assert.deepEqual(
    parseFollowUpOptions('Summary.\nOPTION: Continue\n'),
    {
      text: 'Summary.',
      options: ['Continue'],
    },
  )
})

test('preserves OPTION examples inside fenced/inline code, empty values, and non-directive lines', () => {
  for (const content of [
    '`OPTION: example`',
    '```text\nOPTION: example\n```',
    '~~~text\nOPTION: example\n~~~',
    '```text\nOPTION: example',
    'OPTION:',
    'OPTION:   ',
    'OPTION: ""',
    'NOTOPTION: example',
    'Use OPTION: something inline',
  ]) {
    assert.deepEqual(parseFollowUpOptions(content), { text: content, options: undefined })
  }

  assert.deepEqual(
    parseFollowUpOptions('Use `OPTION: example` in docs.\n\n```md\nOPTION: ignored\n```\n\nOPTION: Real choice'),
    {
      text: 'Use `OPTION: example` in docs.\n\n```md\nOPTION: ignored\n```',
      options: ['Real choice'],
    },
  )
})
