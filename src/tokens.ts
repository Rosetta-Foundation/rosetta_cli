export const CLI_TOKENS = {
  ArchiveService: Symbol.for('ArchiveService'),
  ArchiveRepository: Symbol.for('ArchiveRepository'),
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
