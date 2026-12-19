import * as path from 'node:path'
import * as vscode from 'vscode'
import { expect } from 'chai'
import { changedDeclarations } from '../../packages/extension/src/commands/changedDeclarations'
import {
  TestCase,
  TestFile,
  TestFolder,
  TestSuite,
  getTestData,
} from '../../packages/extension/src/testTreeData'

describe('TestData', () => {
  const ctrl = vscode.tests.createTestController('mocha', 'Vitest')

  function createTestTree(id: string, api: { usesJestTestNamePattern: boolean }) {
    const filepath = path.resolve(__dirname, `./fixtures/discover/00_simple_${id}.ts`)
    const uri = vscode.Uri.file(filepath)
    const folderItem = ctrl.createTestItem(
      path.dirname(filepath),
      path.basename(path.dirname(filepath)),
      uri,
    )
    TestFolder.register(folderItem)
    const testItem = ctrl.createTestItem(filepath, path.basename(filepath), uri)
    ctrl.items.add(testItem)
    const file = TestFile.register(testItem, folderItem, filepath, api as any, {
      project: '',
      pool: 'trheads',
    })
    const suiteItem = ctrl.createTestItem(`${filepath}_1`, 'describe', uri)
    testItem.children.add(suiteItem)

    const testItem1 = ctrl.createTestItem(`${filepath}_1_1`, 'test', uri)

    const testItem2 = ctrl.createTestItem(`${filepath}_1_2`, 'test 1', uri)

    const testItem3 = ctrl.createTestItem(`${filepath}_1_3`, 'test 2', uri)

    suiteItem.children.add(testItem1)
    suiteItem.children.add(testItem2)
    suiteItem.children.add(testItem3)

    const suite = TestSuite.register(suiteItem, testItem, file, false)

    const test1 = TestCase.register(testItem1, suiteItem, file, false)
    const test2 = TestCase.register(testItem2, suiteItem, file, false)
    const test3 = TestCase.register(testItem3, suiteItem, file, false)

    expect(testItem1.parent).to.exist

    return { suite, test1, test2, test3, testItem, testItem1, testItem2, testItem3 }
  }

  it('selects nested declarations on added lines and skips tests without locations', () => {
    const { testItem, testItem1, testItem2 } = createTestTree('patch', {
      usesJestTestNamePattern: false,
    })
    testItem1.range = new vscode.Range(0, 0, 0, 0)
    testItem2.range = new vscode.Range(1, 0, 1, 0)
    const patch = ['@@ -1,2 +1,2 @@', ' same', '-old', '+new'].join('\n')
    expect(changedDeclarations(testItem, patch).map((item) => item.id)).to.deep.equal([
      testItem2.id,
    ])
    expect(changedDeclarations(testItem, '')).to.deep.equal([])
    expect(changedDeclarations(testItem, '@@ -1 +0,0 @@\n-old')).to.deep.equal([])
  })

  describe('TestFile', () => {
    it('getTestNamePattern with jest pattern (vitest < 5)', async () => {
      const { suite, test1, test2, test3 } = createTestTree('jest', {
        usesJestTestNamePattern: true,
      })

      expect(suite.getTestNamePattern()).to.equal('^\\s?describe')
      expect(test1.getTestNamePattern()).to.equal('^\\s?describe test$')
      expect(test2.getTestNamePattern()).to.equal('^\\s?describe test 1$')
      expect(test3.getTestNamePattern()).to.equal('^\\s?describe test 2$')
    })

    it('getTestNamePattern (vitest 5)', async () => {
      const { suite, test1, test2, test3 } = createTestTree('vitest', {
        usesJestTestNamePattern: false,
      })

      expect(suite.getTestNamePattern()).to.equal('^describe')
      expect(test1.getTestNamePattern()).to.equal('^describe > test$')
      expect(test2.getTestNamePattern()).to.equal('^describe > test 1$')
      expect(test3.getTestNamePattern()).to.equal('^describe > test 2$')
    })

    it('throws an error if data was not set', () => {
      expect(() => getTestData({ label: 'invalid test' } as any)).to.throw(
        /Test data not found for "invalid test"/,
      )
    })
  })
})
