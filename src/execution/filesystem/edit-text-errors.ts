export interface TextEditInput {
  base: string
  path: string
  edit?: { content: string; version: string }
}

export class TextEditError extends Error {
  readonly status: 400 | 409 | 413 | 415 | 501
  constructor(status: TextEditError['status'], message: string) {
    super(message)
    this.status = status
  }
}

export const editConflict = () => new TextEditError(409, 'The file changed on disk. Keep a copy of your edits before reopening the source.')
