import { PassThrough } from 'node:stream'
import { expect } from 'chai'
import { onTextData } from '../../packages/extension/src/spawn/textStream'

async function collect(chunks: Buffer[]) {
  const stream = new PassThrough()
  const received: string[] = []
  const ended = new Promise((resolve) => stream.once('end', resolve))
  onTextData(stream, (text) => received.push(text))
  for (const chunk of chunks) stream.write(chunk)
  stream.end()
  await ended
  return received.join('')
}

it('onTextData keeps a two-byte character split between chunks', async () => {
  const bytes = Buffer.from('café ok')
  const split = bytes.indexOf(0xc3) + 1
  expect(await collect([bytes.subarray(0, split), bytes.subarray(split)])).to.equal('café ok')
})

it('onTextData keeps a four-byte character split over several chunks', async () => {
  const bytes = Buffer.from('a\u{1F600}b')
  const cuts = [0, 2, 4, 5, bytes.length]
  const chunks = cuts.slice(1).map((end, i) => bytes.subarray(cuts[i], end))
  expect(await collect(chunks)).to.equal('a\u{1F600}b')
})
