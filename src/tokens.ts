export const CLI_TOKENS = {
  DesktopConfig: Symbol.for('DesktopConfig'),
  DesktopRepository: Symbol.for('DesktopRepository'),
  DesktopService: Symbol.for('DesktopService'),
  Config: Symbol.for('CliConfig'),
  TerminalIO: Symbol.for('TerminalIO'),
  HostRepository: Symbol.for('HostRepository'),
  JournalRepository: Symbol.for('JournalRepository'),
  HandoffRepository: Symbol.for('HandoffRepository'),
  TerminalRepository: Symbol.for('TerminalRepository'),
  RollingService: Symbol.for('RollingService'),
  CliService: Symbol.for('CliService'),
  CliHandler: Symbol.for('CliHandler'),
} as const;
