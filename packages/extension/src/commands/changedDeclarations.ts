import type * as vscode from 'vscode'
import { patchCoordinates } from '@mattbusel/throng-review/coordinates'
import { getTestData } from '../testTreeData'

export function changedDeclarations(file: vscode.TestItem, patch: string): vscode.TestItem[] {
  const added = new Set<number>()
  for (const row of patchCoordinates(patch)) {
    if (row.type === 'added') added.add(row.newLine - 1)
  }

  const tests: vscode.TestItem[] = []
  function visit(item: vscode.TestItem) {
    if (getTestData(item).type === 'test') {
      if (item.range && added.has(item.range.start.line)) tests.push(item)
      return
    }
    item.children.forEach(visit)
  }
  file.children.forEach(visit)
  return tests
}
