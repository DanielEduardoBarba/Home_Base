import { describe, expect, test } from 'bun:test'
import { MAX_ATTACH_BYTES, fileSizeLabel, filesPrompt, isAllowedAttachment, planDraftFiles } from './botChatFiles'

describe('botChatFiles', () => {
  test('allowed types', () => {
    expect(isAllowedAttachment('report.PDF')).toBe(true)
    expect(isAllowedAttachment('data.csv')).toBe(true)
    expect(isAllowedAttachment('notes.docx')).toBe(true)
    expect(isAllowedAttachment('run.sh')).toBe(false)
    expect(isAllowedAttachment('noext')).toBe(false)
  })
  test('limits: type, size, count, total', () => {
    const r = planDraftFiles(
      [{ size: 1 }, { size: 1 }, { size: 1 }],
      [
        { name: 'a.pdf', size: 100 },
        { name: 'b.exe', size: 1 },
        { name: 'big.pdf', size: MAX_ATTACH_BYTES + 1 },
        { name: 'c.txt', size: 5 },
        { name: 'd.txt', size: 5 },
      ],
    )
    expect(r.accept).toEqual([0, 3])
    expect(r.errors).toHaveLength(3)
    expect(planDraftFiles([], [{ name: 'a.pdf', size: 9e6 }, { name: 'b.pdf', size: 9e6 }, { name: 'c.pdf', size: 9e6 }]).accept).toEqual([0, 1])
  })
  test('labels', () => {
    expect(filesPrompt(1)).toBe('Please look at the attached file.')
    expect(filesPrompt(2)).toBe('Please look at the 2 attached files.')
    expect(fileSizeLabel(2048)).toBe('2 KB')
  })
})
