import 'reflect-metadata';
import { Container } from 'inversify';
import type { DesktopConfig } from '../types';
import { CLI_TOKENS as T } from '../tokens';
import {
  DesktopService,
  type IDesktopService,
} from '../services/desktop.service';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import {
  DesktopRepository,
  type IDesktopRepository,
} from '../repositories/desktop.repository';

function setup() {
  const c = new Container();
  const config: DesktopConfig = {
    platform: 'darwin',
    python: '/usr/bin/python3',
    node: '/example/node',
    launcher: '/example/launch.py',
  };
  const launch = jest.fn(async () => {});
  const interactive = jest.fn(() => true);
  c.bind<DesktopConfig>(T.DesktopConfig).toConstantValue(config);
  c.bind<IDesktopRepository>(T.DesktopRepository).toConstantValue({ launch });
  c.bind<ITerminalRepository>(T.TerminalRepository).toConstantValue({
    interactive,
    input: jest.fn(),
    write: jest.fn(),
  });
  c.bind<IDesktopService>(T.DesktopService).to(DesktopService);
  return {
    config,
    launch,
    interactive,
    service: c.get<IDesktopService>(T.DesktopService),
  };
}

test('dispatches only explicit local actions', async () => {
  const { interactive, launch, service } = setup();
  await expect(service.run({ name: 'loom', action: 'private' })).resolves.toBe(
    0,
  );
  expect(launch).toHaveBeenCalledWith('loom');
  interactive.mockReturnValue(false);
  await expect(
    service.run({ name: 'bridge', action: 'private' }),
  ).rejects.toThrow(/interactive/);
  await service.run({ name: 'bridge', action: 'stop' });
  expect(launch).toHaveBeenCalledWith('stop');
  expect(launch).toHaveBeenCalledTimes(2);
});

test('fails closed on unsupported platforms and relative executables', async () => {
  const { config, launch, service } = setup();
  config.platform = 'linux';
  await expect(
    service.run({ name: 'bridge', action: 'private' }),
  ).rejects.toThrow(/macOS/);
  config.platform = 'darwin';
  config.python = './python';
  await expect(
    service.run({ name: 'bridge', action: 'private' }),
  ).rejects.toThrow(/absolute/);
  expect(launch).not.toHaveBeenCalled();
});

test('executes without a shell and omits failed child diagnostics', async () => {
  const { config } = setup();
  const c = new Container();
  c.bind<DesktopConfig>(T.DesktopConfig).toConstantValue(config);
  c.bind<IDesktopRepository>(T.DesktopRepository).to(DesktopRepository);
  const repo = c.get<IDesktopRepository>(T.DesktopRepository);
  config.python = '/usr/bin/true';
  await expect(repo.launch('bridge')).resolves.toBeUndefined();
  config.python = '/missing/private-executable';
  await expect(repo.launch('loom')).rejects.toThrow(
    /^Desktop launcher failed\. Check Python 3, the login session and port 47831\.$/,
  );
});
