#!/usr/bin/python3 -I
"""Black-box tests for the local ./rosetta CLI.

Synthetic, stdlib-only, Python 3.9. Each case uses a temp HOME and a PATH
that contains only fake host executables. The CLI is launched from a
directory other than the workspace root. These tests never invoke real
cursor, codex, or claude binaries and never read private conversation data.
"""

import json
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path


WORKSPACE = Path(__file__).resolve().parent
CLI = WORKSPACE / 'rosetta'
HOST_BINARIES = {
    'cursor': 'agent',
    'codex': 'codex',
    'claude': 'claude',
}
PRIVATE_TOKEN = 'PRIVATE_CONVERSATION_TOKEN_DO_NOT_LEAK'
RESUME_MARK = 'Resume the Ready Room'
UNSAFE_MODEL = '--force'
ACTIVE_TEAM_ID = 29192037
ACTIVE_TEAM_NAME = 'Example'
ACTIVE_TEAM_JSON = json.dumps({
    'teams': [{
        'id': ACTIVE_TEAM_ID,
        'name': ACTIVE_TEAM_NAME,
        'isActive': True,
    }],
})
TEAM_LIST_ARGV = ['team', 'list', '--format', 'json']
SAFE_TEAM_ENV = ('HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL')
CURSOR_SECRET_ENV = (
    'XAI_API_KEY',
    'CURSOR_API_KEY',
    'CURSOR_API_KEY_FILE',
    'GROK_BUILD_API_KEY',
)
PLACEHOLDER_TEAM_ID = '<active-team-id>'
BRIDGE_SERVER = WORKSPACE / 'bridge' / 'dist' / 'index.js'


def _write_executable(path, body):
    path.write_text(body, encoding='utf-8')
    mode = path.stat().st_mode
    path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _fake_script(log_path, exit_path):
    return (
        '#!/usr/bin/python3 -I\n'
        'import json\n'
        'import os\n'
        'import sys\n'
        'log_path = %r\n'
        'exit_path = %r\n'
        'secret_keys = (\n'
        '    "XAI_API_KEY",\n'
        '    "CURSOR_API_KEY",\n'
        '    "CURSOR_API_KEY_FILE",\n'
        '    "GROK_BUILD_API_KEY",\n'
        ')\n'
        'record = {\n'
        '    "name": os.path.basename(sys.argv[0]),\n'
        '    "argv": sys.argv[1:],\n'
        '    "cwd": os.getcwd(),\n'
        '    "env_keys": sorted(os.environ),\n'
        '    "secrets_present": [key for key in secret_keys if key in os.environ],\n'
        '}\n'
        'with open(log_path, "a", encoding="utf-8") as handle:\n'
        '    handle.write(json.dumps(record) + "\\n")\n'
        'code = 0\n'
        'if os.path.exists(exit_path):\n'
        '    with open(exit_path, encoding="utf-8") as handle:\n'
        '        raw = handle.read().strip()\n'
        '        if raw:\n'
        '            code = int(raw)\n'
        'sys.exit(code)\n'
    ) % (str(log_path), str(exit_path))


def _cursor_agent_script(log_path, team_json_path, team_stderr_path,
                         team_exit_path, team_hang_path):
    return (
        '#!/usr/bin/python3 -I\n'
        'import json\n'
        'import os\n'
        'import sys\n'
        'import time\n'
        'log_path = %r\n'
        'team_json_path = %r\n'
        'team_stderr_path = %r\n'
        'team_exit_path = %r\n'
        'team_hang_path = %r\n'
        'secret_keys = (\n'
        '    "XAI_API_KEY",\n'
        '    "CURSOR_API_KEY",\n'
        '    "CURSOR_API_KEY_FILE",\n'
        '    "GROK_BUILD_API_KEY",\n'
        ')\n'
        'record = {\n'
        '    "name": os.path.basename(sys.argv[0]),\n'
        '    "argv": sys.argv[1:],\n'
        '    "cwd": os.getcwd(),\n'
        '    "env_keys": sorted(os.environ),\n'
        '    "secrets_present": [key for key in secret_keys if key in os.environ],\n'
        '}\n'
        'with open(log_path, "a", encoding="utf-8") as handle:\n'
        '    handle.write(json.dumps(record) + "\\n")\n'
        'if sys.argv[1:] == ["team", "list", "--format", "json"]:\n'
        '    if os.path.exists(team_hang_path):\n'
        '        time.sleep(30)\n'
        '    if os.path.exists(team_stderr_path):\n'
        '        with open(team_stderr_path, encoding="utf-8") as handle:\n'
        '            sys.stderr.write(handle.read())\n'
        '    if os.path.exists(team_json_path):\n'
        '        with open(team_json_path, encoding="utf-8") as handle:\n'
        '            sys.stdout.write(handle.read())\n'
        '    code = 0\n'
        '    if os.path.exists(team_exit_path):\n'
        '        with open(team_exit_path, encoding="utf-8") as handle:\n'
        '            raw = handle.read().strip()\n'
        '            if raw:\n'
        '                code = int(raw)\n'
        '    sys.exit(code)\n'
        'sys.exit(0)\n'
    ) % (
        str(log_path),
        str(team_json_path),
        str(team_stderr_path),
        str(team_exit_path),
        str(team_hang_path),
    )


class RosettaCliTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='rosetta-cli-')
        self.root = Path(self._tmp.name)
        self.home = self.root / 'home'
        self.bindir = self.root / 'bin'
        self.cwd = self.root / 'cwd'
        self.log_path = self.root / 'invocations.jsonl'
        self.exit_path = self.root / 'exit_code'
        self.team_json_path = self.root / 'team.json'
        self.team_stderr_path = self.root / 'team.stderr'
        self.team_exit_path = self.root / 'team.exit'
        self.team_hang_path = self.root / 'team.hang'
        self.home.mkdir()
        self.bindir.mkdir()
        self.cwd.mkdir()
        self._install_fakes()
        self._plant_private_decoy()

    def tearDown(self):
        self._tmp.cleanup()

    def _install_fakes(self, names=None):
        wanted = set(names) if names is not None else set(
            list(HOST_BINARIES.values()) + ['reader']
        )
        script = _fake_script(self.log_path, self.exit_path)
        for name in ('agent', 'codex', 'claude', 'reader'):
            target = self.bindir / name
            if name in wanted:
                _write_executable(target, script)
            elif target.exists():
                target.unlink()

    def _plant_private_decoy(self):
        decoy_dir = self.home / '.rosetta' / 'private'
        decoy_dir.mkdir(parents=True)
        self.decoy = decoy_dir / 'conversations.json'
        self.decoy.write_text(
            json.dumps({'secret': PRIVATE_TOKEN}) + '\n',
            encoding='utf-8',
        )
        self.decoy_snapshot = self.decoy.read_text(encoding='utf-8')

    def _env(self):
        return {
            'HOME': str(self.home),
            'PATH': str(self.bindir),
            'LANG': 'C',
            'LC_ALL': 'C',
            'TMPDIR': str(self.root),
            'XDG_CONFIG_HOME': str(self.home / '.config'),
            'XDG_DATA_HOME': str(self.home / '.local' / 'share'),
            'XDG_CACHE_HOME': str(self.home / '.cache'),
            'http_proxy': 'http://127.0.0.1:1',
            'https_proxy': 'http://127.0.0.1:1',
            'HTTP_PROXY': 'http://127.0.0.1:1',
            'HTTPS_PROXY': 'http://127.0.0.1:1',
            'NO_PROXY': '',
        }

    def _run(self, args, **extra_env):
        self.assertTrue(CLI.is_file(), 'missing workspace CLI: %s' % CLI)
        return subprocess.run(
            [str(CLI)] + list(args),
            cwd=str(self.cwd),
            env={**self._env(), **extra_env},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            universal_newlines=True,
        )

    def _invocations(self):
        if not self.log_path.exists():
            return []
        rows = []
        for line in self.log_path.read_text(encoding='utf-8').splitlines():
            if line.strip():
                rows.append(json.loads(line))
        return rows

    def _combined(self, result):
        return (result.stdout or '') + (result.stderr or '')

    def _assert_no_private_leak(self, result):
        blob = self._combined(result)
        for row in self._invocations():
            blob += json.dumps(row)
        self.assertNotIn(PRIVATE_TOKEN, blob)
        self.assertEqual(
            self.decoy.read_text(encoding='utf-8'),
            self.decoy_snapshot,
        )

    def _assert_reader_idle(self):
        names = [row['name'] for row in self._invocations()]
        self.assertNotIn('reader', names)

    def _bridge_config(self, argv):
        self.assertIn('-c', argv)
        return argv[argv.index('-c') + 1]

    def _install_node(self):
        _write_executable(self.bindir / 'node', '#!/bin/sh\nexit 1\n')

    def _install_cursor_team_agent(self, payload=ACTIVE_TEAM_JSON):
        self.team_json_path.write_text(payload + '\n', encoding='utf-8')
        _write_executable(
            self.bindir / 'agent',
            _cursor_agent_script(
                self.log_path,
                self.team_json_path,
                self.team_stderr_path,
                self.team_exit_path,
                self.team_hang_path,
            ),
        )

    def _secret_env(self):
        return {
            'XAI_API_KEY': PRIVATE_TOKEN,
            'CURSOR_API_KEY': PRIVATE_TOKEN + '_CURSOR',
            'CURSOR_API_KEY_FILE': str(self.root / 'cursor-key'),
            'GROK_BUILD_API_KEY': PRIVATE_TOKEN + '_GROK',
        }

    def _require_bridge_build(self):
        if not BRIDGE_SERVER.is_file():
            self.skipTest('bridge/dist/index.js is required for live Bridge launch')

    def test_cli_shebang_is_isolated_python(self):
        first = CLI.read_text(encoding='utf-8').splitlines()[0]
        self.assertEqual(first, '#!/usr/bin/python3 -I')

    def test_hosts_lists_three_and_availability_without_running(self):
        result = self._run(['hosts'])
        self.assertEqual(result.returncode, 0, self._combined(result))
        output = self._combined(result).lower()
        for host in HOST_BINARIES:
            self.assertIn(host, output)
        self.assertEqual(self._invocations(), [])
        self._assert_reader_idle()

        present = self._combined(result)
        (self.bindir / 'codex').unlink()
        missing = self._run(['hosts'])
        self.assertEqual(missing.returncode, 0, self._combined(missing))
        missing_out = self._combined(missing)
        self.assertIn('codex', missing_out.lower())
        self.assertNotEqual(present, missing_out)
        self.assertEqual(self._invocations(), [])

    def test_bare_rosetta_matches_explicit_codex(self):
        self._set_approval_config('approval = "yolo"')
        for args in ([], ['chat', '--host', 'codex']):
            result = self._run(args)
            self.assertEqual(result.returncode, 0, self._combined(result))
            self._assert_no_private_leak(result)
        first, second = self._invocations()
        self.assertEqual(first, second)
        self.assertEqual(first['argv'], ['--dangerously-bypass-approvals-and-sandbox'])
        self.assertEqual(first['name'], 'codex')
        self.assertEqual(Path(first['cwd']).resolve(), WORKSPACE.resolve())
        self._assert_reader_idle()

    def test_chat_launches_mapped_host_from_workspace_root(self):
        for host, binary in HOST_BINARIES.items():
            if self.log_path.exists():
                self.log_path.unlink()
            result = self._run(['chat', '--host', host])
            self.assertEqual(result.returncode, 0, self._combined(result))
            rows = self._invocations()
            self.assertEqual(len(rows), 1, rows)
            self.assertEqual(rows[0]['name'], binary)
            self.assertEqual(rows[0]['argv'], [])
            self.assertEqual(
                Path(rows[0]['cwd']).resolve(),
                WORKSPACE.resolve(),
            )
            self._assert_reader_idle()
            self._assert_no_private_leak(result)

    def test_chat_model_passes_model_name(self):
        result = self._run(
            ['chat', '--host', 'cursor', '--model', 'test-model']
        )
        self.assertEqual(result.returncode, 0, self._combined(result))
        rows = self._invocations()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]['name'], 'agent')
        self.assertEqual(rows[0]['argv'], ['--model', 'test-model'])
        self.assertEqual(Path(rows[0]['cwd']).resolve(), WORKSPACE.resolve())

    def test_chat_resume_uses_fixed_prompt_without_private_data(self):
        result = self._run(['chat', '--host', 'claude', '--resume'])
        self.assertEqual(result.returncode, 0, self._combined(result))
        rows = self._invocations()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]['name'], 'claude')
        joined = ' '.join(rows[0]['argv'])
        self.assertIn(RESUME_MARK, joined)
        self.assertNotIn(PRIVATE_TOKEN, joined)
        self.assertNotEqual(rows[0]['argv'], [])
        self._assert_reader_idle()
        self._assert_no_private_leak(result)

    def test_resume_does_not_invoke_local_private_reader(self):
        result = self._run(['chat', '--host', 'codex', '--resume'])
        self.assertEqual(result.returncode, 0, self._combined(result))
        names = [row['name'] for row in self._invocations()]
        self.assertEqual(names, ['codex'])
        self._assert_reader_idle()
        self._assert_no_private_leak(result)

    def test_exit_status_is_propagated(self):
        self.exit_path.write_text('42\n', encoding='utf-8')
        result = self._run(['chat', '--host', 'codex'])
        self.assertEqual(result.returncode, 42, self._combined(result))
        rows = self._invocations()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]['name'], 'codex')

    def test_dry_run_shows_selection_without_invoking(self):
        result = self._run(['chat', '--dry-run', '--host', 'codex'])
        self.assertEqual(result.returncode, 0, self._combined(result))
        output = self._combined(result).lower()
        self.assertIn('codex', output)
        self.assertEqual(self._invocations(), [])
        self._assert_reader_idle()

    def test_missing_host_flag_errors(self):
        result = self._run(['chat'])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self._invocations(), [])

    def _set_approval_config(self, text):
        config = self.home / '.config' / 'rosetta' / 'config.toml'
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(text, encoding='utf-8')

    def test_personal_yolo_and_cli_overrides_reach_each_interactive_host(self):
        self._set_approval_config('# Personal only\napproval = "yolo" # interactive\n')
        for host, yolo, auto in (
            ('cursor', ['--yolo'], ['--auto-review', '--sandbox', 'enabled']),
            ('codex', ['--dangerously-bypass-approvals-and-sandbox'],
             ['--ask-for-approval', 'never', '--sandbox', 'workspace-write']),
            ('claude', ['--permission-mode', 'bypassPermissions'],
             ['--permission-mode', 'acceptEdits']),
        ):
            for flags, expected in (([], yolo), (['--approval', 'ask'], []),
                                    (['--approval', 'auto'], auto)):
                with self.subTest(host=host, flags=flags):
                    result = self._run(['chat', '--host', host] + flags)
                    self.assertEqual(result.returncode, 0, self._combined(result))
                    self.assertEqual(self._invocations()[-1]['argv'], expected)
                    self.assertEqual('YOLO' in result.stderr, expected == yolo)

    def test_bridge_approval_is_independent_of_worker_provider(self):
        self._set_approval_config("approval = 'auto'\n")
        for provider in ('cursor', 'xai'):
            for flags, mode, tool_mode in (([], 'auto', 'approve'),
                                           (['--approval', 'ask'], 'ask', 'writes'),
                                           (['--yolo'], 'yolo', 'approve')):
                args = ['chat', '--bridge', '--workers', provider, '--dry-run']
                result = self._run(args + flags)
                self.assertEqual(result.returncode, 0, self._combined(result))
                preview = json.loads(result.stdout)
                self.assertEqual(preview['approval'], mode)
                config = self._bridge_config(preview['argv'])
                self.assertIn('default_tools_approval_mode="%s"' % tool_mode, config)
                self.assertNotIn('--yolo', config)
                self.assertNotIn('bypass', config)
                self.assertIn('"--workers","%s"' % provider, config)
        self.assertEqual(self._invocations(), [])

    def test_invalid_preferences_and_conflicting_or_rolling_flags_fail_closed(self):
        for text in ('approval = "typo"', 'approval = "ask"\napproval = "yolo"',
                     'approval = yolo', '[project]\napproval = "yolo"'):
            self._set_approval_config(text)
            result = self._run(['chat', '--host', 'codex'])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Invalid', result.stderr)
        for flags in (['--approval', 'ask', '--yolo'], ['--rolling', '--yolo'],
                      ['--approval', 'invalid']):
            result = self._run(['chat', '--host', 'codex'] + flags)
            self.assertNotEqual(result.returncode, 0)
        self._set_approval_config('approval = "yolo"')
        preview = self._run(['chat', '--host', 'codex', '--rolling', '--dry-run'])
        self.assertEqual(preview.returncode, 0, self._combined(preview))
        self.assertNotIn('bypass', preview.stdout)
        self.assertIn('read-only', preview.stdout)
        self.assertEqual(self._invocations(), [])

    def test_bridge_preview_scopes_registration_and_hides_key(self):
        result = self._run(['chat', '--bridge', '--model', 'gpt-6.3-astra',
                            '--dry-run'], XAI_API_KEY=PRIVATE_TOKEN)
        self.assertEqual(result.returncode, 0, self._combined(result))
        preview = json.loads(result.stdout)
        self.assertEqual(preview['host'], 'codex')
        self.assertEqual(preview['argv'][-2:], ['--model', 'gpt-6.3-astra'])
        self.assertIn('--no-daemon', preview['argv'])
        config = preview['argv'][preview['argv'].index('-c') + 1]
        self.assertIn('mcp_servers.rosetta_bridge', config)
        self.assertIn('required=true', config)
        self.assertIn('env_vars=["XAI_API_KEY"]', config)
        self.assertIn(str(WORKSPACE / 'bridge/dist/index.js'), config)
        self.assertIn('"--workers","xai"', config)
        self.assertEqual(self._invocations(), [])
        self._assert_no_private_leak(result)

        explicit = self._run(
            ['chat', '--bridge', '--workers', 'xai', '--dry-run'],
            XAI_API_KEY=PRIVATE_TOKEN,
        )
        self.assertEqual(explicit.returncode, 0, self._combined(explicit))
        explicit_config = self._bridge_config(json.loads(explicit.stdout)['argv'])
        self.assertIn('"--workers","xai"', explicit_config)
        self.assertIn('env_vars=["XAI_API_KEY"]', explicit_config)
        self.assertEqual(self._invocations(), [])
        self._assert_no_private_leak(explicit)

    def test_bridge_rejects_other_hosts_and_private_or_rolling_context(self):
        for args in (['--host', 'cursor'], ['--host', 'claude'],
                     ['--rolling'], ['--resume']):
            result = self._run(['chat', '--bridge', '--dry-run'] + args)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('--bridge requires', result.stderr)
        self.assertEqual(self._invocations(), [])

    def test_bridge_requires_runtime_and_key_before_host_launch(self):
        result = self._run(['chat', '--bridge'])
        self.assertIn('Bridge needs Node', result.stderr)
        _write_executable(self.bindir / 'node', '#!/bin/sh\nexit 1\n')
        result = self._run(['chat', '--bridge'])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self._invocations(), [])
        if (WORKSPACE / 'bridge/dist/index.js').is_file():
            self.assertIn('XAI_API_KEY', result.stderr)
            launch = self._run(['chat', '--host', 'codex', '--bridge'],
                               XAI_API_KEY=PRIVATE_TOKEN)
            self.assertEqual(launch.returncode, 0, self._combined(launch))
            self.assertEqual(self._invocations()[0]['name'], 'codex')
            self.assertIn('paid', launch.stdout)
            config = self._bridge_config(self._invocations()[0]['argv'])
            self.assertIn('"--workers","xai"', config)
            self.assertIn('env_vars=["XAI_API_KEY"]', config)
            self.assertIn('XAI_API_KEY', self._invocations()[0]['secrets_present'])
            self._assert_no_private_leak(launch)

    def test_missing_host_binary_errors_without_fallback(self):
        (self.bindir / 'agent').unlink()
        result = self._run(['chat', '--host', 'cursor'])
        self.assertNotEqual(result.returncode, 0)
        names = [row['name'] for row in self._invocations()]
        self.assertEqual(names, [])
        self.assertNotIn('codex', names)
        self.assertNotIn('claude', names)

    def test_unsafe_model_option_is_rejected(self):
        result = self._run(
            ['chat', '--host', 'codex', '--model=%s' % UNSAFE_MODEL]
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self._invocations(), [])
        self._assert_reader_idle()

    def test_workers_requires_bridge(self):
        for workers in ('xai', 'cursor'):
            result = self._run(['chat', '--host', 'codex', '--workers', workers])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('--workers requires --bridge', result.stderr)
        invalid = self._run(
            ['chat', '--bridge', '--workers', 'other', '--dry-run']
        )
        self.assertNotEqual(invalid.returncode, 0)
        self.assertEqual(self._invocations(), [])

    def test_cursor_bridge_preview_is_offline_and_uses_placeholders(self):
        secrets = self._secret_env()
        present = self._run(
            ['chat', '--bridge', '--workers', 'cursor', '--dry-run'],
            **secrets
        )
        self.assertEqual(present.returncode, 0, self._combined(present))
        preview = json.loads(present.stdout)
        config = self._bridge_config(preview['argv'])
        agent = str(self.bindir / 'agent')
        expected = ','.join(json.dumps(value) for value in (
            str(BRIDGE_SERVER),
            '--workers',
            'cursor',
            '--agent',
            agent,
            '--team-id',
            PLACEHOLDER_TEAM_ID,
        ))
        self.assertIn('args=[' + expected + ']', config)
        self.assertNotIn('env_vars=', config)
        self.assertNotIn('XAI_API_KEY', config)
        self.assertEqual(self._invocations(), [])
        self._assert_no_private_leak(present)

        (self.bindir / 'agent').unlink()
        missing = self._run(
            ['chat', '--bridge', '--workers', 'cursor', '--dry-run']
        )
        self.assertEqual(missing.returncode, 0, self._combined(missing))
        missing_config = self._bridge_config(json.loads(missing.stdout)['argv'])
        missing_args = ','.join(json.dumps(value) for value in (
            str(BRIDGE_SERVER),
            '--workers',
            'cursor',
            '--agent',
            'agent',
            '--team-id',
            PLACEHOLDER_TEAM_ID,
        ))
        self.assertIn('args=[' + missing_args + ']', missing_config)
        self.assertEqual(self._invocations(), [])

    def test_cursor_bridge_launch_verifies_team_and_strips_keys(self):
        self._require_bridge_build()
        self._install_node()
        self._install_cursor_team_agent()
        self.team_stderr_path.write_text(PRIVATE_TOKEN + '\n', encoding='utf-8')
        result = self._run(
            ['chat', '--bridge', '--workers', 'cursor'],
            **self._secret_env()
        )
        self.assertEqual(result.returncode, 0, self._combined(result))
        self.assertIn(ACTIVE_TEAM_NAME, result.stdout)
        self.assertIn(str(ACTIVE_TEAM_ID), result.stdout)
        self.assertIn('Grok 4.7 Extra High Fast', result.stdout)
        self.assertIn('overage', result.stdout.lower())
        rows = self._invocations()
        self.assertEqual([row['name'] for row in rows], ['agent', 'codex'])
        team_row, host_row = rows
        self.assertEqual(team_row['argv'], TEAM_LIST_ARGV)
        self.assertEqual(Path(team_row['cwd']).resolve(), Path('/').resolve())
        self.assertNotEqual(Path(team_row['cwd']).resolve(), WORKSPACE.resolve())
        team_env = set(team_row['env_keys'])
        self.assertTrue(set(SAFE_TEAM_ENV).issubset(team_env))
        leaked_parent = {
            'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
            'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
            'NO_PROXY',
        }
        self.assertEqual(team_env.intersection(leaked_parent), set())
        self.assertEqual(team_env.intersection(CURSOR_SECRET_ENV), set())
        self.assertEqual(team_row['secrets_present'], [])
        config = self._bridge_config(host_row['argv'])
        expected = ','.join(json.dumps(value) for value in (
            str(BRIDGE_SERVER),
            '--workers',
            'cursor',
            '--agent',
            str(self.bindir / 'agent'),
            '--team-id',
            str(ACTIVE_TEAM_ID),
        ))
        self.assertIn('args=[' + expected + ']', config)
        self.assertNotIn('env_vars=', config)
        for key in CURSOR_SECRET_ENV:
            self.assertNotIn(key, config)
        self.assertEqual(host_row['secrets_present'], [])
        self.assertNotIn(PRIVATE_TOKEN, self._combined(result))
        self._assert_no_private_leak(result)

    def test_cursor_bridge_does_not_require_xai_key(self):
        self._require_bridge_build()
        self._install_node()
        self._install_cursor_team_agent()
        result = self._run(['chat', '--bridge', '--workers', 'cursor'])
        self.assertEqual(result.returncode, 0, self._combined(result))
        self.assertEqual(
            [row['name'] for row in self._invocations()],
            ['agent', 'codex'],
        )
        self.assertNotIn('XAI_API_KEY', result.stderr)

    def test_cursor_bridge_fails_closed_before_host(self):
        self._require_bridge_build()
        self._install_node()
        cases = [
            ('missing-agent', None),
            ('bad-json', '{'),
            ('no-active', json.dumps({
                'teams': [{'id': 1, 'name': 'Idle', 'isActive': False}],
            })),
            ('two-active', json.dumps({
                'teams': [
                    {'id': 1, 'name': 'One', 'isActive': True},
                    {'id': 2, 'name': 'Two', 'isActive': True},
                ],
            })),
            ('string-id', json.dumps({
                'teams': [{'id': '29192037', 'name': 'Example', 'isActive': True}],
            })),
            ('zero-id', json.dumps({
                'teams': [{'id': 0, 'name': 'Example', 'isActive': True}],
            })),
            ('negative-id', json.dumps({
                'teams': [{'id': -4, 'name': 'Example', 'isActive': True}],
            })),
            ('bool-id', json.dumps({
                'teams': [{'id': True, 'name': 'Example', 'isActive': True}],
            })),
        ]
        for label, payload in cases:
            if self.log_path.exists():
                self.log_path.unlink()
            if label == 'missing-agent':
                (self.bindir / 'agent').unlink()
            else:
                self._install_cursor_team_agent(payload)
            self.team_stderr_path.write_text(
                PRIVATE_TOKEN + ' stderr leak\n', encoding='utf-8'
            )
            result = self._run(
                ['chat', '--bridge', '--workers', 'cursor'],
                **self._secret_env()
            )
            self.assertNotEqual(result.returncode, 0, label)
            names = [row['name'] for row in self._invocations()]
            self.assertNotIn('codex', names, label)
            self.assertNotIn(PRIVATE_TOKEN, self._combined(result), label)
            if label == 'missing-agent':
                self.assertEqual(names, [])
                self.assertIn('agent', result.stderr.lower())
            else:
                self.assertEqual(names, ['agent'], label)
                self.assertIn('active Cursor team', result.stderr)

        if self.log_path.exists():
            self.log_path.unlink()
        self._install_cursor_team_agent()
        self.team_exit_path.write_text('7\n', encoding='utf-8')
        failed = self._run(['chat', '--bridge', '--workers', 'cursor'])
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(
            [row['name'] for row in self._invocations()],
            ['agent'],
        )
        self.assertIn('active Cursor team', failed.stderr)

    def test_cursor_bridge_team_list_timeout_fails_before_host(self):
        self._require_bridge_build()
        self._install_node()
        self._install_cursor_team_agent()
        self.team_hang_path.write_text('hang\n', encoding='utf-8')
        self.team_stderr_path.write_text(PRIVATE_TOKEN + '\n', encoding='utf-8')
        result = self._run(['chat', '--bridge', '--workers', 'cursor'])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(
            [row['name'] for row in self._invocations()],
            ['agent'],
        )
        self.assertIn('active Cursor team', result.stderr)
        self.assertNotIn(PRIVATE_TOKEN, self._combined(result))

    def test_xai_workers_still_require_key_and_forward_env(self):
        self._require_bridge_build()
        self._install_node()
        missing = self._run(['chat', '--bridge', '--workers', 'xai'])
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn('XAI_API_KEY', missing.stderr)
        self.assertEqual(self._invocations(), [])
        launch = self._run(
            ['chat', '--bridge', '--workers', 'xai'],
            XAI_API_KEY=PRIVATE_TOKEN,
        )
        self.assertEqual(launch.returncode, 0, self._combined(launch))
        row = self._invocations()[0]
        self.assertEqual(row['name'], 'codex')
        config = self._bridge_config(row['argv'])
        expected = ','.join(json.dumps(value) for value in (
            str(BRIDGE_SERVER),
            '--workers',
            'xai',
        ))
        self.assertIn('args=[' + expected + ']', config)
        self.assertIn('env_vars=["XAI_API_KEY"]', config)
        self.assertEqual(row['secrets_present'], ['XAI_API_KEY'])
        self._assert_no_private_leak(launch)


if __name__ == '__main__':
    unittest.main()
