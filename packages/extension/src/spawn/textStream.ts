import type { Readable } from 'node:stream'

/**
 * Reads a child process stream as text. Chunks are decoded with a streaming UTF-8
 * decoder, so a character split between two chunks is not replaced with U+FFFD.
 */
export function onTextData(stream: Readable, listener: (text: string) => void) {
  stream.setEncoding('utf8')
  stream.on('data', listener)
}
