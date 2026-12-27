#!/usr/bin/env node
import 'reflect-metadata';
import {
  ArchiveRepository,
  type IArchiveRepository,
} from './repositories/archive.repository';
import {
  ArchiveService,
  type IArchiveService,
} from './services/archive.service';
import { Container } from 'inversify';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CLI_TOKENS as T } from './tokens';
import {
  DesktopService,
  type IDesktopService,
} from './services/desktop.service';
import {
  DesktopRepository,
  type IDesktopRepository,
} from './repositories/desktop.repository';
import type { DesktopConfig, Config, TerminalIO } from './types';
import { CliHandler, type ICliHandler } from './cli.handler';
import { CliService, type ICliService } from './services/cli.service';
import {
  RollingService,
  type IRollingService,
} from './services/rolling.service';
import {
  HostRepository,
  type IHostRepository,
} from './repositories/host.repository';
import {
  JournalRepository,
  type IJournalRepository,
} from './repositories/journal.repository';
import {
  HandoffRepository,
  type IHandoffRepository,
} from './repositories/handoff.repository';
import {
  TerminalRepository,
  type ITerminalRepository,
} from './repositories/terminal.repository';

// Native hosts inherit this build's entry point, independent of the workspace.
process.env.ROSETTA_CLI_ENTRY = __filename;
const container = new Container();
container.bind<DesktopConfig>(T.DesktopConfig).toConstantValue({
  platform: process.platform,
  python: process.env.ROSETTA_DESKTOP_PYTHON ?? '/usr/bin/python3',
  node: process.execPath,
  launcher: join(__dirname, '..', 'prototype', 'loom', 'launch.py'),
});
container.bind<IDesktopRepository>(T.DesktopRepository).to(DesktopRepository);
container.bind<IDesktopService>(T.DesktopService).to(DesktopService);
container.bind<Config>(T.Config).toConstantValue({
  workspace: resolve(process.env.ROSETTA_WORKSPACE ?? process.cwd()),
  storage:
    process.env.ROSETTA_STORAGE ??
    join(homedir(), '.local', 'share', 'rosetta', 'cli', 'sessions'),
  executableSuffix: process.platform === 'win32' ? '.exe' : undefined,
  searchPath: process.env.PATH ?? '',
  reader: process.env.ROSETTA_HANDOFF_READER,
});
container.bind<TerminalIO>(T.TerminalIO).toConstantValue({
  input: process.stdin,
  output: process.stdout,
});
container.bind<IArchiveRepository>(T.ArchiveRepository).to(ArchiveRepository);
container.bind<IArchiveService>(T.ArchiveService).to(ArchiveService);
container.bind<IHostRepository>(T.HostRepository).to(HostRepository);
container.bind<IJournalRepository>(T.JournalRepository).to(JournalRepository);
container.bind<IHandoffRepository>(T.HandoffRepository).to(HandoffRepository);
container
  .bind<ITerminalRepository>(T.TerminalRepository)
  .to(TerminalRepository);
container.bind<ICliService>(T.CliService).to(CliService);
container.bind<IRollingService>(T.RollingService).to(RollingService);
container.bind<ICliHandler>(T.CliHandler).to(CliHandler);

const handler = container.get<ICliHandler>(T.CliHandler);
handler.run(process.argv.slice(2)).then(
  (status) => {
    process.exitCode = status;
  },
  (error: unknown) => {
    console.error(
      error instanceof Error ? error.message : 'Rosetta command failed',
    );
    process.exitCode = 1;
  },
);
