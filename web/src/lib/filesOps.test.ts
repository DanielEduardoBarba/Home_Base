import { describe, expect, test } from 'bun:test'
import {
  entryNameError,
  isUneditableError,
  isWithin,
  joinPath,
  remapPath,
  splitUploadConflicts,
  stemRange,
} from './filesOps'

describe('filesOps', () => {
  test('joinPath handles root and trailing slashes', () => {
    expect(joinPath('/', 'a.txt')).toBe('/a.txt')
    expect(joinPath('/srv/app/', 'b')).toBe('/srv/app/b')
    expect(joinPath('/srv/app', 'b')).toBe('/srv/app/b')
  })

  test('isWithin does not match sibling prefixes', () => {
    expect(isWithin('/a/b', '/a/b')).toBe(true)
    expect(isWithin('/a/b/c.txt', '/a/b')).toBe(true)
    expect(isWithin('/a/bc', '/a/b')).toBe(false)
  })

  test('remapPath follows renamed files and folders', () => {
    expect(remapPath('/a/x.md', '/a/x.md', '/a/y.md')).toBe('/a/y.md')
    expect(remapPath('/a/src/x.ts', '/a/src', '/a/lib')).toBe('/a/lib/x.ts')
    expect(remapPath('/a/srcx/x.ts', '/a/src', '/a/lib')).toBe('/a/srcx/x.ts')
  })

  test('entryNameError', () => {
    expect(entryNameError('  ', [])).toBe('Enter a name')
    expect(entryNameError('..', [])).toBe('That name is reserved')
    expect(entryNameError('a/b', [])).toContain('cannot contain')
    expect(entryNameError('x.md', ['x.md'])).toContain('already exists')
    expect(entryNameError('x.md', ['x.md'], 'x.md')).toBe('')
    expect(entryNameError('new.md', ['x.md'])).toBe('')
  })

  test('stemRange selects the name before the last dot', () => {
    expect(stemRange('report.final.md')).toEqual([0, 12])
    expect(stemRange('.env')).toEqual([0, 4])
    expect(stemRange('Makefile')).toEqual([0, 8])
  })

  test('splitUploadConflicts', () => {
    const { fresh, conflicts } = splitUploadConflicts(
      [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
      ['b', 'z'],
    )
    expect(fresh.map((f) => f.name)).toEqual(['a', 'c'])
    expect(conflicts.map((f) => f.name)).toEqual(['b'])
  })

  test('isUneditableError', () => {
    expect(isUneditableError('Binary file — cannot open in text editor')).toBe(true)
    expect(isUneditableError('File too large to edit in browser (9 bytes)')).toBe(true)
    expect(isUneditableError('Not found')).toBe(false)
  })
})
