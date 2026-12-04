/** 1.26 — non-image attachments in a bot's chat (limits mirror the server). */
export const MAX_ATTACH_FILES = 5
export const MAX_ATTACH_BYTES = 10 * 1024 * 1024
export const MAX_ATTACH_TOTAL = 25 * 1024 * 1024
export const ATTACH_EXTENSIONS = [
  'pdf', 'txt', 'md', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'xml', 'rtf', 'docx', 'xlsx', 'pptx', 'odt', 'ods',
]
/** For <input accept>. */
export const ATTACH_ACCEPT = ATTACH_EXTENSIONS.map((e) => `.${e}`).join(',')

export type ChatFileRef = { name: string; path: string; size: number; mimeType: string }
export type DraftFile = { name: string; size: number; mimeType: string; data: string }

export function attachmentExt(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function isAllowedAttachment(name: string): boolean {
  return ATTACH_EXTENSIONS.includes(attachmentExt(name))
}

/** Which of `incoming` (name/size) can join `existing`; the rest get a reason. */
export function planDraftFiles(
  existing: Array<{ size: number }>,
  incoming: Array<{ name: string; size: number }>,
): { accept: number[]; errors: string[] } {
  const accept: number[] = []
  const errors: string[] = []
  let count = existing.length
  let total = existing.reduce((s, f) => s + f.size, 0)
  incoming.forEach((f, i) => {
    if (!isAllowedAttachment(f.name)) {
      errors.push(`${f.name}: type not supported (${ATTACH_EXTENSIONS.join(', ')})`)
      return
    }
    if (f.size <= 0) {
      errors.push(`${f.name}: empty file`)
      return
    }
    if (f.size > MAX_ATTACH_BYTES) {
      errors.push(`${f.name}: larger than 10 MB`)
      return
    }
    if (count >= MAX_ATTACH_FILES) {
      errors.push(`At most ${MAX_ATTACH_FILES} files per message.`)
      return
    }
    if (total + f.size > MAX_ATTACH_TOTAL) {
      errors.push(`${f.name}: attachments over 25 MB in total`)
      return
    }
    count += 1
    total += f.size
    accept.push(i)
  })
  return { accept, errors }
}

export function filesPrompt(n: number): string {
  return n === 1 ? 'Please look at the attached file.' : `Please look at the ${n} attached files.`
}

export function fileSizeLabel(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
