"""Build an isolated Hermes profile for a vetted custom model provider."""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import stat
import subprocess
import tempfile
import time
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from dotenv import dotenv_values


_PLUGIN_INVENTORY = '''
import json
from hermes_cli.plugins_discovery import collect_directory_manifests, discover_entrypoint_manifests
from hermes_cli.plugins_manifest import manifest_key
rows = collect_directory_manifests() + discover_entrypoint_manifests()
print(json.dumps(sorted({value for row in rows for value in (manifest_key(row), row.name) if value})))
'''


def discover_plugin_ids(python, source_root):
    """Ask the installed Hermes for metadata; do not load user config or credentials."""
    with tempfile.TemporaryDirectory(prefix='desk-hermes-inventory-') as home:
        environment = {'PATH': os.defpath, 'HOME': home, 'HERMES_HOME': home,
                       'PYTHONPATH': str(Path(source_root).resolve()), 'HERMES_DISABLE_LAZY_INSTALLS': '1',
                       'HERMES_ACP_SKIP_CONFIGURED_MCP': '1', 'AWS_EC2_METADATA_DISABLED': 'true',
                       'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1',
                       'NO_PROXY': '127.0.0.1,localhost'}
        try:
            result = subprocess.run([str(python), '-c', _PLUGIN_INVENTORY], cwd=home, env=environment,
                                    capture_output=True, text=True, timeout=25, check=False)
            identifiers = json.loads(result.stdout) if result.returncode == 0 else None
        except (OSError, subprocess.SubprocessError, ValueError):
            identifiers = None
    if not isinstance(identifiers, list) or not identifiers or any(not isinstance(item, str) or not item for item in identifiers):
        raise ValueError('Hermes 插件清单不可核验')
    return sorted(set(identifiers))


def _credential_name(value):
    return (isinstance(value, str) and bool(re.fullmatch(r'[A-Z][A-Z0-9_]{0,127}', value))
            and value.endswith(('_KEY', '_TOKEN'))
            and not value.startswith(('HERMES_', 'PYTHON', 'NODE_', 'DYLD_', 'LD_')))


def read_provider_config(home, process_environment):
    home = Path(home)
    try:
        config = yaml.safe_load((home / 'config.yaml').read_text(encoding='utf-8'))
    except (OSError, yaml.YAMLError) as error:
        raise ValueError('Hermes 配置不可读') from error
    model = config.get('model') if isinstance(config, dict) else None
    provider_name = model.get('provider') if isinstance(model, dict) else None
    if not isinstance(provider_name, str) or not provider_name.startswith('custom:'):
        raise ValueError('当前只支持明确配置的自定义 Hermes 模型服务')
    providers = config.get('providers')
    provider = providers.get(provider_name.removeprefix('custom:')) if isinstance(providers, dict) else None
    key_name = provider.get('key_env') if isinstance(provider, dict) else None
    if not _credential_name(key_name):
        raise ValueError('Hermes 模型服务凭据标识无效')
    try:
        file_values = dotenv_values(home / '.env', interpolate=False)
    except OSError as error:
        raise ValueError('Hermes 模型服务凭据不可读') from error
    value = process_environment.get(key_name) or file_values.get(key_name)
    return config, {key_name: value} if isinstance(value, str) and value else {}


def configured_model_choice(config):
    """Show only the model explicitly configured for the isolated provider."""
    model = config.get('model') if isinstance(config, dict) else None
    providers = config.get('providers') if isinstance(config, dict) else None
    provider = model.get('provider') if isinstance(model, dict) else None
    default = model.get('default') if isinstance(model, dict) else None
    if not isinstance(provider, str) or not provider.startswith('custom:'):
        return []
    name = provider.removeprefix('custom:')
    if not name or not isinstance(providers, dict) or not isinstance(providers.get(name), dict):
        return []
    if not isinstance(default, str) or not default.strip():
        return []
    default = default.strip()
    ident = f'{provider.lower()}:{default}'
    if not _board_model_id(ident):
        return []
    return [{'id': ident, 'label': f'{default}（当前配置）'}]


def _board_model_id(value):
    # Both the board's initial run and Gateway accept at most 128 characters.
    return bool(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}', value))


def _seed_public_cache(source, target, validate):
    nofollow = getattr(os, 'O_NOFOLLOW', None)
    if nofollow is None or source.parent.is_symlink():
        return
    try:
        fd = os.open(source, os.O_RDONLY | nofollow | getattr(os, 'O_NONBLOCK', 0))
        with os.fdopen(fd, 'rb') as stream:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 32 * 1024 * 1024:
                return
            content = stream.read(32 * 1024 * 1024 + 1)
        if len(content) > 32 * 1024 * 1024:
            return
        if not validate(json.loads(content)):
            return
        target.parent.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
        # Keep the original age so Hermes can refresh stale metadata itself.
        os.utime(target, ns=(metadata.st_atime_ns, metadata.st_mtime_ns))
    except (OSError, ValueError, UnicodeError):
        # A missing or invalid registry is not a model connection failure.
        return


def _valid_curated_catalog(data):
    if not isinstance(data, dict) or not isinstance(data.get('version'), int) or data['version'] > 1:
        return False
    providers = data.get('providers')
    if not isinstance(providers, dict):
        return False
    for name, provider in providers.items():
        if not isinstance(name, str) or not isinstance(provider, dict) or not isinstance(provider.get('models'), list):
            return False
        if any(not isinstance(model, dict) or not isinstance(model.get('id'), str) or not model['id'].strip()
               for model in provider['models']):
            return False
    return True


def seed_model_registry(source_home, profile, source_root=None):
    """Reuse public model metadata only; never copy credentials or user history."""
    source_home, profile = Path(source_home), Path(profile)
    _seed_public_cache(source_home / 'models_dev_cache.json', profile / 'models_dev_cache.json',
                       lambda data: isinstance(data, dict) and bool(data))
    _seed_public_cache(source_home / 'cache/model_catalog.json', profile / 'cache/model_catalog.json',
                       _valid_curated_catalog)
    if source_root is not None:
        # A cold ACP session otherwise blocks on optional remote catalog fetches.
        # Keep a valid user cache first; preserve age for Hermes' background refresh.
        _seed_public_cache(Path(source_root) / 'website/static/api/model-catalog.json',
                           profile / 'cache/model_catalog.json', _valid_curated_catalog)


def create_isolated_profile(parent, source_config, secrets, *, disabled_plugins, enable_file_tools=False):
    model = source_config.get('model') if isinstance(source_config, dict) else None
    if not isinstance(model, dict) or not isinstance(model.get('provider'), str) or not model['provider'].startswith('custom:'):
        raise ValueError('当前只支持明确配置的自定义 Hermes 模型服务')
    name = model['provider'].removeprefix('custom:')
    providers = source_config.get('providers')
    provider = providers.get(name) if isinstance(providers, dict) else None
    if not name or not isinstance(provider, dict) or not isinstance(model.get('default'), str) or not model['default'].strip():
        raise ValueError('Hermes 模型或服务配置不完整')
    allowed = {'name', 'base_url', 'default_model', 'key_env', 'transport', 'api_mode'}
    if set(provider) - allowed or any(not isinstance(value, str) for value in provider.values()):
        raise ValueError('Hermes 模型服务包含未验证的配置')
    endpoint = provider.get('base_url', '')
    parsed = urlsplit(endpoint)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError('Hermes 模型服务地址不可用于隔离配置')
    model_endpoint = model.get('base_url')
    if model_endpoint and (not isinstance(model_endpoint, str) or model_endpoint.rstrip('/') != endpoint.rstrip('/')):
        raise ValueError('Hermes 模型与服务地址不一致')
    key_name = provider.get('key_env', '')
    if not _credential_name(key_name) or not isinstance(secrets.get(key_name), str) or not secrets[key_name]:
        raise ValueError('Hermes 模型服务凭据不可用')
    if not isinstance(disabled_plugins, list) or not disabled_plugins or any(not isinstance(item, str) or not item for item in disabled_plugins):
        raise ValueError('Hermes 内置插件清单尚未核验')
    clean_model = {key: model[key] for key in ('provider', 'default', 'base_url', 'api_mode') if key in model}
    if any(not isinstance(value, str) for value in clean_model.values()):
        raise ValueError('Hermes 模型配置无效')
    if 'supports_vision' in model:
        if not isinstance(model['supports_vision'], bool):
            raise ValueError('Hermes 模型图片能力配置必须为布尔值')
        clean_model['supports_vision'] = model['supports_vision']
    clean_config = {'model': clean_model, 'providers': {name: dict(provider)},
                    'platform_toolsets': {'acp': ['file', 'no_mcp'] if enable_file_tools else ['no_mcp']}, 'mcp_servers': {},
                    'plugins': {'enabled': [], 'disabled': sorted(set(disabled_plugins))},
                    'auxiliary': {'title_generation': {'model_upgrade_enabled': False}},
                    'memory': {'memory_enabled': False, 'user_profile_enabled': False}}
    profile = Path(tempfile.mkdtemp(prefix='hermes-profile-', dir=parent))
    os.chmod(profile, 0o700)
    config_file = profile / 'config.yaml'
    descriptor = os.open(config_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
        json.dump(clean_config, stream, ensure_ascii=False)
    environment = {'PATH': os.defpath, 'HOME': str(profile), 'HERMES_HOME': str(profile),
                   'HERMES_DISABLE_LAZY_INSTALLS': '1', 'HERMES_ACP_SKIP_CONFIGURED_MCP': '1',
                   key_name: secrets[key_name]}
    return profile, environment


@dataclass(frozen=True, eq=False)
class HermesOwnedProfile:
    path: Path
    environment: dict = field(repr=False)


class HermesOwnedProfiles:
    """Process-local ownership for disposable profiles; never accepts user profile paths."""
    def __init__(self, parent):
        self.parent = Path(parent).resolve()
        self._owners = {}

    def create(self, owner, config, secrets, *, disabled_plugins, enable_file_tools=False):
        profile, environment = create_isolated_profile(self.parent, config, secrets, disabled_plugins=disabled_plugins,
                                                       enable_file_tools=enable_file_tools)
        record = HermesOwnedProfile(profile, environment)
        self._owners[record] = owner
        return record

    def identifier(self, owner, profile):
        if profile not in self._owners or self._owners[profile] != owner:
            raise ValueError('Hermes 会话归属不一致')
        if profile.path.is_symlink() or profile.path.resolve().parent != self.parent:
            raise ValueError('Hermes 会话目录归属不一致')
        return str(profile.path)

    def remember(self, owner, profile_id):
        if not isinstance(profile_id, str):
            raise ValueError('Hermes 会话目录标识无效')
        path = Path(profile_id)
        if not path.is_absolute() or path.parent != self.parent or not re.fullmatch(r'hermes-profile-[a-zA-Z0-9_-]+', path.name):
            raise ValueError('Hermes 会话目录标识无效')
        if path.is_symlink() or not path.is_dir() or path.resolve().parent != self.parent:
            raise ValueError('Hermes 会话目录不可用')
        profile = HermesOwnedProfile(path, {})
        self._owners[profile] = owner
        return profile

    def snapshot(self, source, target, owner):
        if source is target or source not in self._owners or target not in self._owners or \
                self._owners[source] != owner or self._owners[target] != owner:
            raise ValueError('Hermes 会话归属不一致；未迁移')
        for record in (source, target):
            if record.path.is_symlink() or record.path.resolve().parent != self.parent:
                raise ValueError('Hermes 会话目录归属不一致；未迁移')
        original, destination = source.path / 'state.db', target.path / 'state.db'
        if original.is_symlink() or not original.is_file():
            raise ValueError('Hermes 会话数据库不可用；未迁移')
        if os.path.lexists(destination):
            raise ValueError('Hermes 目标数据库已存在；不会覆盖')
        # Reserve a private destination; SQLite backup includes committed WAL pages.
        fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        started = time.monotonic()
        def progress(_status, _remaining, _total):
            if time.monotonic() - started > 10:
                raise TimeoutError('Hermes 会话快照超时')
        try:
            with closing(sqlite3.connect(original.as_uri() + '?mode=ro', uri=True, timeout=5)) as reader, \
                 closing(sqlite3.connect(destination, timeout=5)) as writer:
                reader.backup(writer, pages=256, progress=progress)
                if writer.execute('PRAGMA quick_check').fetchone() != ('ok',):
                    raise ValueError('Hermes 会话快照校验失败')
        except (sqlite3.Error, OSError, TimeoutError) as error:
            raise ValueError('Hermes 会话快照失败；原记录未覆盖') from error


class HermesIsolatedFactory:
    """Create an owned process with isolated data and only one selected provider."""
    def __init__(self, source_root, source_home, profile_parent, process_environment, *, enable_file_tools=False, profiles=None):
        self.source_root = Path(source_root).resolve()
        self.python = self.source_root / 'venv/bin/python'
        self.source_home = Path(source_home).expanduser().resolve()
        self.profile_parent = Path(profile_parent).resolve()
        if not self.python.is_file() or not self.profile_parent.is_dir():
            raise ValueError('Hermes 安装或隔离目录不可用')
        self.enable_file_tools = enable_file_tools
        self.profiles = profiles or HermesOwnedProfiles(self.profile_parent)
        if enable_file_tools:
            try:
                probe = subprocess.run([str(self.python), '-c', 'import snowballstemmer'],
                                       env={'PATH': os.defpath}, capture_output=True, timeout=10, check=False)
            except (OSError, subprocess.SubprocessError) as error:
                raise ValueError('Hermes 文件工具依赖不可核验') from error
            if probe.returncode:
                raise ValueError('Hermes 文件工具缺少 snowballstemmer 依赖')
        _config, selected = read_provider_config(self.source_home, process_environment)
        self.provider = _config['model']['provider']
        allowed = set(selected) | {'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'}
        self.process_environment = {key: value for key, value in process_environment.items() if key in allowed}

    async def discover_models(self):
        """Ask an isolated ACP session for this provider's models without sending a prompt."""
        config, secrets = read_provider_config(self.source_home, self.process_environment)
        if config['model']['provider'] != self.provider:
            raise ValueError('Hermes 模型服务配置已改变，请重新加载')
        models = configured_model_choice(config)
        plugins = await asyncio.to_thread(discover_plugin_ids, self.python, self.source_root)
        with tempfile.TemporaryDirectory(prefix='hermes-models-', dir=self.profile_parent) as directory:
            workspace = Path(directory)
            profile, environment = create_isolated_profile(workspace, config, secrets, disabled_plugins=plugins)
            seed_model_registry(self.source_home, profile, self.source_root)
            connection = self._connect(workspace, environment)
            try:
                async with asyncio.timeout(60):
                    await connection.start()
                    result = await connection.new_session()
            finally:
                await connection.close()
            state = result.get('models') if isinstance(result, dict) else None
            available = state.get('availableModels') if isinstance(state, dict) else None
            seen = {model['id'] for model in models}
            prefix = self.provider.lower() + ':'
            for row in available if isinstance(available, list) else []:
                ident = row.get('modelId') if isinstance(row, dict) else None
                if not isinstance(ident, str) or not ident.startswith(prefix) or ident in seen:
                    continue
                name = ident[len(prefix):]
                if not name or not _board_model_id(ident):
                    continue
                seen.add(ident)
                models.append({'id': ident, 'label': name})
            return models

    def __call__(self, _command, workspace):
        plugins = discover_plugin_ids(self.python, self.source_root)
        config, secrets = read_provider_config(self.source_home, self.process_environment)
        _profile, environment = create_isolated_profile(self.profile_parent, config, secrets, disabled_plugins=plugins,
                                                        enable_file_tools=self.enable_file_tools)
        seed_model_registry(self.source_home, _profile, self.source_root)
        return self._connect(workspace, environment)

    def create_owned(self, owner, workspace, source=None):
        plugins = discover_plugin_ids(self.python, self.source_root)
        config, secrets = read_provider_config(self.source_home, self.process_environment)
        profile = self.profiles.create(owner, config, secrets, disabled_plugins=plugins, enable_file_tools=self.enable_file_tools)
        seed_model_registry(self.source_home, profile.path, self.source_root)
        if source is not None:
            self.profiles.snapshot(source, profile, owner)
        transport = self._connect(workspace, dict(profile.environment))
        transport.owned_profile = profile
        return transport

    def owned_identifier(self, owner, profile):
        return self.profiles.identifier(owner, profile)

    def restore_owned(self, owner, workspace, profile_id):
        source = self.profiles.remember(owner, profile_id)
        return self.create_owned(owner, workspace, source)

    def _connect(self, workspace, environment):
        from .hermes_acp_transport import HermesACPTransport
        environment['PYTHONPATH'] = str(self.source_root)
        environment['AWS_EC2_METADATA_DISABLED'] = 'true'
        for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'):
            if value := self.process_environment.get(key):
                environment[key] = value
        entry = Path(__file__).with_name('hermes_acp_entry.py')
        return HermesACPTransport([str(self.python), str(entry)], workspace, environment=environment)
