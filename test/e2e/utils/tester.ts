import { basename } from 'node:path'
import fs, { readFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { afterEach, vi } from 'vitest'

export class VSCodeTester {
  public tree: TesterTree
  public errors: TesterErrorOutput

  constructor(
    public page: Page,
    private logPath: string,
  ) {
    this.tree = new TesterTree(page, logPath)
    this.errors = new TesterErrorOutput(page)
  }

  async openTestTab() {
    const tabLocator = this.page.getByRole('tab', { name: 'Testing' })
    const attribute = await tabLocator.getAttribute('aria-selected')
    if (attribute !== 'true') await tabLocator.locator('a').click()
  }

  async runAllTests() {
    await this.page
      .getByRole('toolbar', { name: 'Testing actions', exact: true })
      .getByRole('button', { name: /^Run Tests$/ })
      .first()
      .click()
  }
}

class TesterTree {
  constructor(
    private page: Page,
    private logPath: string,
  ) {}

  getResultsLocator() {
    return this.page.locator(`.result-summary > [custom-hover]`)
  }

  getFileItem(file: string, project?: string) {
    const name = basename(file)
    const label = project ? `${name} [${project}]` : name
    return new TesterTestItem(
      name,
      // VS Code can attach failed tests to the chat with a similar label
      this.page.locator(`[role="treeitem"][aria-label*="${label} ("]`),
      this.page,
      project,
      this.logPath,
    )
  }

  async expand(path: string) {
    const segments = path.split('/')
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]
      const locator = this.page
        // not yet run
        .locator(`[aria-label*="${segment} ("][aria-level="${i + 1}"]`)
        // test already run
        .or(this.page.locator(`[aria-label="${segment}"][aria-level="${i + 1}"]`))
      // VS Code can ignore a click on an item that was just rendered,
      // so click again if the item is still collapsed
      await expect(async () => {
        const state = await locator.getAttribute('aria-expanded')
        if (state === 'true') return
        await locator.click({ force: true })
        await expect(locator).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 })
      }).toPass({ timeout: 30_000 })
    }
  }
}

class TesterErrorOutput {
  constructor(private page: Page) {}

  async getInlineErrors() {
    const locator = this.page.locator('.test-error-content-widget')
    const text = await locator.allInnerTexts()
    return text.map((t) => t.trim().replace(/\s/g, ' '))
  }

  async getInlineExpectedOutput() {
    return await this.page
      .locator('.test-output-peek .editor.original .view-lines[role="presentation"]')
      .textContent()
  }

  async getInlineActualOutput() {
    return await this.page
      .locator('.test-output-peek .editor.modified .view-lines[role="presentation"]')
      .textContent()
  }
}

export class TesterTestItem {
  constructor(
    public name: string,
    public locator: Locator,
    public page: Page,
    public project: string | undefined,
    private logPath: string,
  ) {}

  async run() {
    await this.locator.hover()
    await this.locator.getByLabel('Run Test', { exact: true }).click()
  }

  async debug() {
    await this.locator.hover()
    await this.locator.getByLabel('Debug Test', { exact: true }).click()
  }

  async coverage() {
    await this.locator.hover()
    await this.locator.getByLabel('Run Test with Coverage', { exact: true }).click()
  }

  async toggleContinuousRun() {
    await this.locator.hover()
    await this.locator.getByLabel(/Turn (on|off) Continuous Run/).click()
    await vi.waitUntil(
      () => {
        const log = readFileSync(this.logPath, 'utf-8')
        return log.includes('Watching test files') || log.includes('Watching all test files')
      },
      {
        timeout: 5_000,
      },
    )
  }

  async navigate() {
    // click on the label, the center can be covered by the action buttons
    await this.locator.click({ force: true, position: { x: 50, y: 10 } })
    await this.locator.press('Alt+Enter')
    // await this.locator.getByLabel(/Go to Test/).click()
    // wait until the page is navigated
    await this.page.getByRole('tab', { name: new RegExp(this.name) }).waitFor()
  }
}

const originalFiles = new Map<string, string>()
const createdFiles = new Set<string>()
const renamedPaths = new Map<string, string>()
afterEach(() => {
  originalFiles.forEach((content, file) => {
    fs.writeFileSync(file, content, 'utf-8')
  })
  createdFiles.forEach((file) => {
    if (fs.existsSync(file)) fs.unlinkSync(file)
  })
  renamedPaths.forEach((originalPath, currentPath) => {
    if (fs.existsSync(currentPath)) fs.renameSync(currentPath, originalPath)
  })
  originalFiles.clear()
  createdFiles.clear()
  renamedPaths.clear()
})

export function addFile(file: string, content: string) {
  createdFiles.add(file)
  fs.writeFileSync(file, content, 'utf-8')
}

export function deleteFile(file: string) {
  const content = fs.readFileSync(file, 'utf-8')
  if (!originalFiles.has(file)) originalFiles.set(file, content)
  fs.unlinkSync(file)
}

export function editFile(file: string, callback: (content: string) => string) {
  const content = fs.readFileSync(file, 'utf-8')
  if (!originalFiles.has(file)) originalFiles.set(file, content)
  fs.writeFileSync(file, callback(content), 'utf-8')
}

export function renameFile(from: string, to: string) {
  if (!renamedPaths.has(from)) renamedPaths.set(to, from)
  fs.renameSync(from, to)
}
