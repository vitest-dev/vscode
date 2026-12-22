# test-e2e

On macOS, VS Code runs headless by default: its windows are invisible and don't take the focus. To see them, set `HEADED`:

```sh
HEADED=true pnpm test-e2e
```

The same variable works for the unit and integration tests (`pnpm test`). On Windows and Linux the window is always visible; on Linux you can hide it with `xvfb-run`.

To open playwright inspector, either run with `PWDEBUG` (it also shows the window)

```sh
PWDEBUG=1 pnpm test-e2e
```

or use `page.pause` inside a test code together with `HEADED=true`

```ts
await page.pase()
```
