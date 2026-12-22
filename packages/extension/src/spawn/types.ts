export interface ExtensionWorkerProcess {
  closed: boolean
  /** Stops the process without waiting for the running tests. Not available in the debug mode. */
  kill?: () => void
  onExit: (listener: (code: number | null) => void) => () => void
}
