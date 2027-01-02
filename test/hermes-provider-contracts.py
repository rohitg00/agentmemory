import importlib.util
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
import json
import os
import sys
import types
from pathlib import Path
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / 'integrations/hermes/__init__.py'


class ProviderContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name)
        (self.home / '.agentmemory').mkdir()
        self.env = patch.dict(os.environ, {
            'HOME': str(self.home), 'USERPROFILE': str(self.home), 'HERMES_HOME': str(self.home / '.hermes'),
        }, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)
        self.addCleanup(self.temp.cleanup)
        scope = types.ModuleType('agent.secret_scope')
        scope.get_secret = os.environ.get
        scope.current_secret_scope = lambda: None
        scope.current_secret_scope_home = lambda: None
        scope.serves_routed_profile = lambda: False
        agent = types.ModuleType('agent')
        agent.secret_scope = scope
        constants = types.ModuleType('hermes_constants')
        constants.get_hermes_home = lambda: Path(os.environ['HERMES_HOME'])
        runtime = types.ModuleType('agent.runtime_cwd')
        runtime.resolve_agent_cwd = Path.cwd
        modules = patch.dict(sys.modules, {
            'agent': agent,
            'agent.secret_scope': scope,
            'hermes_constants': constants,
            'agent.runtime_cwd': runtime,
        })
        modules.start()
        self.addCleanup(modules.stop)


    def load(self):
        spec = importlib.util.spec_from_file_location('hermes_contract', PLUGIN)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.module = module
        return module

    def test_missing_scoped_accessor_never_falls_back_to_environment_or_files(self):
        os.environ['AGENTMEMORY_SECRET'] = 'process-secret-must-not-be-used'
        (self.home / '.agentmemory/secret').write_text('file-secret-must-not-be-used')
        module = self.load()
        with patch.dict(sys.modules, {'agent.secret_scope': None}):
            self.assertFalse(module.AgentMemoryProvider().is_available())
            self.assertIn('scoped credential access is unavailable', module.AgentMemoryProvider().unavailable_reason())
            with self.assertRaises(RuntimeError):
                module._environment_value('AGENTMEMORY_SECRET')

    def test_missing_profile_home_api_never_uses_process_home(self):
        provider = self.provider()
        self.calls.clear()
        with patch.dict(sys.modules, {'hermes_constants': None}):
            self.assertFalse(provider.is_available())
            self.assertIn('profile home access is unavailable', provider.unavailable_reason())
            with self.assertRaisesRegex(RuntimeError, 'profile home'):
                provider.initialize('other', hermes_home=os.environ['HERMES_HOME'])
            result = json.loads(provider.handle_tool_call('memory_save', {'content': 'private'}))
            self.assertEqual(result['errorCode'], 'configuration_changed')
        self.assertEqual(self.calls, [])

    def test_provider_never_reads_credential_files(self):
        (self.home / '.agentmemory/secret').write_text('other-application-secret')
        (self.home / '.agentmemory/.env').write_text('AGENTMEMORY_URL=https://other.invalid\nAGENTMEMORY_SECRET=other-secret\n')
        module = self.load()
        original = Path.read_text
        def read(path, *args, **kwargs):
            self.assertNotIn(path.name, ('.env', 'secret'))
            return original(path, *args, **kwargs)
        with patch.object(Path, 'read_text', read):
            self.assertEqual(module._configuration(), (module.DEFAULT_BASE_URL, ''))
        self.assertNotIn('AGENTMEMORY_SECRET', os.environ)

    @contextmanager
    def scoped_runtime(self):
        active_home = ContextVar('test_home', default=Path(os.environ['HERMES_HOME']))
        values = ContextVar('test_secrets', default=None)
        provenance = ContextVar('test_scope_home', default=None)
        agent = types.ModuleType('agent')
        scope = types.ModuleType('agent.secret_scope')
        constants = types.ModuleType('hermes_constants')
        scope.current_secret_scope = values.get
        scope.current_secret_scope_home = provenance.get
        scope.serves_routed_profile = lambda: True
        def get_secret(name):
            if values.get() is None:
                raise RuntimeError('missing profile scope')
            return values.get().get(name)
        scope.get_secret = get_secret
        agent.secret_scope = scope
        constants.get_hermes_home = active_home.get
        @contextmanager
        def bound(home, secrets, stamped_home=None):
            tokens = (active_home.set(home), values.set(secrets), provenance.set(stamped_home or home))
            try:
                yield
            finally:
                active_home.reset(tokens[0])
                values.reset(tokens[1])
                provenance.reset(tokens[2])
        with patch.dict(sys.modules, {'agent': agent, 'agent.secret_scope': scope, 'hermes_constants': constants}):
            yield bound

    def provider(self, **kwargs):
        module = self.load()
        self.calls = []
        def request(base, path, body=None, **options):
            self.calls.append((base, path, body, options))
            return {"session": {"id": body["sessionId"]}} if path == "session/start" else {"success": True}
        module._api = request
        provider = module.AgentMemoryProvider()
        provider.initialize('old-session', cwd=str(self.home), **kwargs)
        return provider

    def test_config_precedence_and_no_saved_credential_on_url_override(self):
        profile = self.home / 'profile'
        profile.mkdir()
        (profile / 'agentmemory.json').write_text(json.dumps({'url': 'https://configured.invalid/', 'secret': 'synthetic-config-secret'}))
        os.environ['HERMES_HOME'] = str(profile)
        module = self.load()
        self.assertEqual(module._configuration(), ('https://configured.invalid', ''))
        self.assertTrue(module.AgentMemoryProvider().is_available())
        os.environ['AGENTMEMORY_URL'] = 'https://override.invalid'
        self.assertEqual(module._configuration(), ('https://override.invalid', ''))
        os.environ['AGENTMEMORY_SECRET'] = 'synthetic-explicit-secret'
        self.assertEqual(module._configuration(), ('https://override.invalid', 'synthetic-explicit-secret'))

    def test_config_respects_initialize_home_and_does_not_save_secrets(self):
        provider = self.provider()
        profile = self.home / 'profile'
        provider.save_config({'url': 'http://127.0.0.1:9999', 'secret': 'must-not-be-saved'}, str(profile))
        self.assertEqual(json.loads((profile / 'agentmemory.json').read_text()), {'url': 'http://127.0.0.1:9999'})
        with self.assertRaises(ValueError):
            provider.save_config({'url': 'https://user:secret@example.invalid'}, str(profile))
        self.assertEqual(json.loads((profile / 'agentmemory.json').read_text()), {'url': 'http://127.0.0.1:9999'})
        os.environ['HERMES_HOME'] = str(profile)
        provider.initialize('profile-session', cwd=str(self.home), hermes_home=str(profile))
        self.assertEqual(self.calls[-1][0], 'http://127.0.0.1:9999')

    def test_malformed_config_falls_back_and_invalid_explicit_url_is_unavailable(self):
        profile = self.home / '.hermes'
        profile.mkdir()
        (profile / 'agentmemory.json').write_text('{')
        module = self.load()
        self.assertEqual(module._configuration()[0], module.DEFAULT_BASE_URL)
        for value in ['[]', '{"url": false}', '{"url": 123}']:
            (profile / 'agentmemory.json').write_text(value)
            self.assertEqual(module._configuration()[0], module.DEFAULT_BASE_URL)
        os.environ['AGENTMEMORY_URL'] = 'file:///tmp/memory'
        self.assertFalse(module.AgentMemoryProvider().is_available())

    def test_url_delimiters_fail_closed_without_rejecting_encoded_paths(self):
        module = self.load()
        module.urlopen = lambda *a, **k: self.fail('invalid endpoint reached the network')
        endpoints = ['http://localhost:3111/base' + suffix for suffix in ('?', '#', '?query', '#fragment')]
        for endpoint in [*endpoints, 'ftp://localhost/base', 'file://localhost/base']:
            self.assertFalse(module._validate_url(endpoint), endpoint)
            self.assertEqual(module._api(endpoint, 'search')['errorCode'], 'invalid_url')
        for suffix in ['%3F', '%23']:
            self.assertTrue(module._validate_url('http://localhost:3111/base' + suffix))

    def test_remote_http_fails_closed_before_setup_or_dispatch(self):
        module = self.load()
        module.urlopen = lambda *a, **k: self.fail('insecure endpoint reached the network')
        provider = module.AgentMemoryProvider()
        for url in ['http://127.2.3.4', 'http://[::1]', 'http://localhost', 'https://memory.example']:
            self.assertTrue(module._validate_url(url), url)
        for url in ['http://127.example.invalid', 'http://localhost.example', 'http://192.168.0.1', 'http://[::2]']:
            os.environ['AGENTMEMORY_URL'] = url
            self.assertFalse(provider.is_available())
            with self.assertRaisesRegex(ValueError, 'HTTPS'):
                provider.save_config({'url': url}, str(self.home))
            with self.assertRaisesRegex(ValueError, 'HTTPS'):
                provider.initialize('test')
            for secret in ['', 'synthetic']:
                for setting in ['', '0', '1']:
                    os.environ['AGENTMEMORY_REQUIRE_HTTPS'] = setting
                    result = module._api(url, 'save', {'content': 'private'}, secret=secret)
                    self.assertEqual(result['errorCode'], 'invalid_url')
                    self.assertNotIn('synthetic', result['error'])

    def test_authentication_offline_and_invalid_responses_are_distinguishable(self):
        module = self.load()
        for error, code in [(HTTPError('http://localhost', 401, 'private details', None, None), 'authentication'), (URLError('private address'), 'unavailable')]:
            module.urlopen = lambda *a, error=error, **k: (_ for _ in ()).throw(error)
            result = module._api('http://localhost', 'search', {'query': 'test'})
            self.assertFalse(result['success'])
            self.assertEqual(result['errorCode'], code)
            self.assertNotIn('private', result['error'])
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return b'[]'
        module.urlopen = lambda *a, **k: Response()
        self.assertEqual(module._api('http://localhost', 'search')['errorCode'], 'invalid_response')

    def test_endpoint_change_does_not_receive_a_different_endpoints_credentials(self):
        module = self.load()
        os.environ['AGENTMEMORY_URL'] = 'https://remote.invalid'
        seen = []
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return b'{"success":true}'
        def intercept(request, **kwargs):
            seen.append(request.get_header('Authorization'))
            return Response()
        module.urlopen = intercept
        provider = module.AgentMemoryProvider()
        provider.initialize('session', cwd=str(self.home))
        os.environ['AGENTMEMORY_SECRET'] = 'different-profile-secret'
        os.environ['AGENTMEMORY_URL'] = 'https://different.invalid'
        provider.handle_tool_call('memory_save', {'content': 'test'})
        self.assertEqual(seen, [None])

    def test_credentials_rotate_for_the_same_endpoint(self):
        module = self.load()
        os.environ['AGENTMEMORY_SECRET'] = 'synthetic-first'
        calls = []
        module._api = lambda *a, **k: calls.append(k['secret']) or {'success': True}
        provider = module.AgentMemoryProvider()
        provider.initialize('session', cwd=str(self.home))
        os.environ['AGENTMEMORY_SECRET'] = 'synthetic-second'
        provider.handle_tool_call('memory_save', {'content': 'test'})
        os.environ['AGENTMEMORY_SECRET'] = 'synthetic-third'
        provider.handle_tool_call('memory_save', {'content': 'test'})
        self.assertEqual(calls, ['synthetic-first', 'synthetic-second', 'synthetic-third'])

    def test_routed_scope_never_falls_back_to_process_secrets_or_unscoped_profile(self):
        module = self.load()
        os.environ['AGENTMEMORY_SECRET'] = 'other-profile-secret'
        with self.scoped_runtime() as bound:
            self.assertFalse(module.AgentMemoryProvider().is_available())
            with bound(self.home / '.hermes', {}):
                self.assertEqual(module._configuration(), (module.DEFAULT_BASE_URL, ''))
            with bound(self.home / '.hermes', {}, self.home / 'other'):
                self.assertFalse(module.AgentMemoryProvider().is_available())

    def test_replacement_evolves_only_exact_owned_previous_content(self):
        provider = self.provider()
        next_id = [0]
        evolved = []
        def request(base, path, body, **kwargs):
            if path == 'evolve':
                evolved.append(body['memoryId'])
            self.assertIn(path, ['remember', 'evolve'])
            next_id[0] += 1
            return {'success': True, 'memory': {'id': f'mem_{next_id[0]}', 'content': body.get('content', body.get('newContent')), 'project': provider._project, 'agentId': provider._agent_id}}
        self.module._api = request
        provider.on_memory_write('add', 'memory', 'old unrelated fact')
        provider.on_memory_write('replace', 'memory', 'completely different replacement', {'previous_content': 'old unrelated fact'})
        self.assertEqual(evolved, ['mem_1'])
        provider.on_memory_write('replace', 'memory', 'other', {'previous_content': 'old'})
        provider.on_memory_write('replace', 'user', 'other', {'previous_content': 'completely different replacement'})
        self.assertEqual(evolved, ['mem_1'])
        self.assertNotIn('old unrelated fact', (provider._hermes_home / 'agentmemory-mirrors.json').read_text())

    def test_mirror_locks_and_releases_one_byte_when_fcntl_is_unavailable(self):
        provider = self.provider()
        locks = []
        runtime = types.SimpleNamespace(
            LK_NBLCK=1, LK_UNLCK=2,
            locking=lambda fd, mode, size: locks.append((fd, mode, size)),
        )
        self.module._api = lambda *a, **k: {'success': True, 'memory': {
            'id': 'mem_example', 'content': 'example',
            'project': provider._project, 'agentId': provider._agent_id,
        }}
        with patch.dict(sys.modules, {'fcntl': None, 'msvcrt': runtime}):
            provider.on_memory_write('add', 'memory', 'example')
        self.assertEqual(len(locks), 2)
        fd = locks[0][0]
        self.assertEqual(locks, [(fd, runtime.LK_NBLCK, 1), (fd, runtime.LK_UNLCK, 1)])
        records = json.loads((provider._hermes_home / 'agentmemory-mirrors.json').read_text())
        self.assertEqual(records[provider._mirror_key('memory', 'example')], 'mem_example')

    def test_mirror_ownership_survives_restart_and_failed_evolve_keeps_old_mapping(self):
        provider = self.provider()
        next_id = [0]
        evolved = []
        fail = [True]
        def request(base, path, body, **kwargs):
            if path == 'evolve':
                evolved.append(body['memoryId'])
                if fail[0]:
                    return {'success': False, 'errorCode': 'unavailable'}
            if path in ['remember', 'evolve']:
                next_id[0] += 1
                return {'success': True, 'memory': {'id': f'mem_{next_id[0]}', 'content': body.get('content', body.get('newContent')), 'project': provider._project, 'agentId': provider._agent_id}}
            return {'success': True}
        self.module._api = request
        provider.on_memory_write('add', 'memory', 'old')
        another = self.module.AgentMemoryProvider()
        another.initialize('restarted', cwd=str(self.home))
        another.on_memory_write('replace', 'memory', 'new', {'previous_content': 'old'})
        fail[0] = False
        another.on_memory_write('replace', 'memory', 'new', {'previous_content': 'old'})
        self.assertEqual(evolved, ['mem_1', 'mem_1'])
        records = json.loads((provider._hermes_home / 'agentmemory-mirrors.json').read_text())
        self.assertNotIn(provider._mirror_key('memory', 'old'), records)

    def test_external_evolution_conflict_never_deletes_or_creates_a_competing_record(self):
        provider = self.provider()
        self.module._api = lambda *a, **k: {'success': True, 'memory': {'id': 'mem_old', 'content': 'old', 'project': provider._project, 'agentId': provider._agent_id}}
        provider.on_memory_write('add', 'memory', 'old')
        calls = []
        self.module._api = lambda base, path, body, **k: calls.append((path, body)) or {'success': False, 'code': 'not_latest'}
        provider.on_memory_write('replace', 'memory', 'new', {'previous_content': 'old'})
        self.assertEqual(calls, [('evolve', {'memoryId': 'mem_old', 'newContent': 'new'})])
        self.assertEqual(json.loads((provider._hermes_home / 'agentmemory-mirrors.json').read_text())[provider._mirror_key('memory', 'old')], 'mem_old')

    def test_foreign_identity_response_does_not_establish_mirror_ownership(self):
        provider = self.provider()
        self.module._api = lambda *a, **k: {'success': True, 'memory': {'id': 'mem_foreign', 'content': 'new', 'project': provider._project, 'agentId': 'someone-else'}}
        provider.on_memory_write('add', 'memory', 'new')
        self.assertFalse((provider._hermes_home / 'agentmemory-mirrors.json').exists())

    def test_same_returned_id_is_never_deleted(self):
        provider = self.provider()
        deleted = []
        def request(base, path, body, **kwargs):
            if path in ('remember', 'evolve'):
                return {'success': True, 'memory': {'id': 'mem_same', 'content': body.get('content', body.get('newContent')), 'project': provider._project, 'agentId': provider._agent_id}}
            deleted.append(path)
            return {'success': True}
        self.module._api = request
        provider.on_memory_write('add', 'memory', 'old')
        provider.on_memory_write('replace', 'memory', 'new', {'previous_content': 'old'})
        self.assertEqual(deleted, [])

    def test_redirects_refuse_to_forward_credentials(self):
        module = self.load()
        request = module.Request('http://localhost:3111', headers={'Authorization': 'Bearer synthetic'})
        with self.assertRaises(HTTPError):
            module._NoRedirect().redirect_request(request, None, 302, 'redirect', {}, 'https://remote.invalid')

    def test_native_save_preserves_metadata_and_search_preserves_result_identity(self):
        provider = self.provider()
        result = json.loads(provider.handle_tool_call('memory_save', {'content': 'remember this', 'concepts': 'one, two,one', 'files': ['a.py', 'b.py'], 'agentId': 'agent-a'}))
        self.assertTrue(result['success'])
        payload = self.calls[-1][2]
        self.assertEqual(payload['concepts'], ['one', 'two'])
        self.assertEqual(payload['files'], ['a.py', 'b.py'])
        self.assertEqual(payload['agentId'], 'agent-a')
        self.assertEqual(payload['project'], self.home.name)
        expected = {'results': [{'observation': {'id': 'mem_one', 'concepts': ['one'], 'files': ['a.py']}, 'score': 0.8}]}
        self.module._api = lambda *a, **k: expected
        self.assertEqual(json.loads(provider.handle_tool_call('memory_recall', {'query': 'remember'})), expected)

    def test_prefetch_expands_scoped_compact_hits_and_keeps_beyond_title_evidence(self):
        provider = self.provider()
        calls = []
        def request(base, path, body, **kwargs):
            calls.append(body)
            if 'query' in body:
                return {'results': [{'obsId': 'mem_long', 'sessionId': 'memory', 'title': 'truncated title'}]}
            return {'results': [{'observation': {'id': 'mem_long', 'title': 'truncated title', 'narrative': 'prefix ' * 40 + 'BEYOND_TITLE_EVIDENCE'}}]}
        self.module._api = request
        context = provider.prefetch('query')
        self.assertIn('BEYOND_TITLE_EVIDENCE', context)
        self.assertEqual(calls[1], {'expandIds': [{'obsId': 'mem_long', 'sessionId': 'memory'}], 'project': provider._project, 'agentId': provider._agent_id})
        self.assertEqual(calls[0]['agentId'], provider._agent_id)
        self.assertFalse(calls[0]['includeLessons'])
        self.module._api = lambda *a, **k: {'results': None}
        self.assertEqual(provider.prefetch('query'), '')
        self.module._api = lambda *a, **k: {'results': [{'obsId': 7}, None, {'title': 'unknown'}]}
        self.assertEqual(provider.prefetch('query'), '')
        self.module._api = lambda base, path, body, **k: {'results': [{'obsId': 'mem_missing'}]} if 'query' in body else {'success': False, 'errorCode': 'authentication'}
        self.assertEqual(provider.prefetch('query'), '')

    def test_prefetch_cache_is_scoped_one_shot_and_invalidated_by_writes(self):
        provider = self.provider()
        calls = []
        self.module._api = lambda *a, **k: calls.append(a) or {'results': [{'observation': {'title': 'known', 'narrative': 'details'}}]}
        provider.queue_prefetch('query')
        self.assertEqual(len(calls), 1)
        self.assertIn('details', provider.prefetch('query'))
        self.assertEqual(len(calls), 1)
        provider.prefetch('query')
        self.assertEqual(len(calls), 2)
        provider.queue_prefetch('query')
        provider.sync_turn('user', 'answer')
        count = len(calls)
        provider.prefetch('query')
        self.assertEqual(len(calls), count + 1)

    def test_availability_does_not_contact_the_server(self):
        module = self.load()
        with patch.object(module, 'urlopen', side_effect=AssertionError('unexpected request')) as api:
            self.assertTrue(module.AgentMemoryProvider().is_available())
            api.assert_not_called()

    def test_turn_uses_the_observation_wire_fields_and_accepts_host_metadata(self):
        provider = self.provider()
        self.calls.clear()
        provider.sync_turn('question', 'answer', session_id='old-session', future_host_field=True)
        observations = [body for _, path, body, _ in self.calls if path == 'observe']
        self.assertEqual(len(observations), 1)
        self.assertEqual(observations[0]['hookType'], 'post_tool_use')
        data = observations[0]['data']
        self.assertEqual(data['tool_input'], 'question')
        self.assertEqual(data['tool_output'], 'answer')

    def test_invalid_tool_arguments_never_reach_network(self):
        provider = self.provider()
        before = len(self.calls)
        for name, args in [('memory_save', {}), ('memory_save', {'content': 'x', 'files': [2]}), ('memory_save', {'content': 'x', 'project': ''}), ('memory_recall', {'query': 'x', 'limit': True}), ('memory_recall', {'query': 'x', 'limit': 0}), ('memory_search', {'query': 'x', 'targetLayer': 'private'}), ('memory_save', [])]:
            self.assertFalse(json.loads(provider.handle_tool_call(name, args))['success'], (name, args))
        self.assertEqual(len(self.calls), before)

    def test_search_failure_does_not_become_empty_success(self):
        provider = self.provider()
        self.module._api = lambda *a, **k: {'success': False, 'errorCode': 'authentication', 'error': 'Check AGENTMEMORY_SECRET.'}
        for name in ['memory_recall', 'memory_search', 'memory_save']:
            result = json.loads(provider.handle_tool_call(name, {'query': 'query', 'content': 'content'}))
            self.assertEqual(result['errorCode'], 'authentication')
            self.assertNotIn('results', result)

    def test_native_search_tools_exclude_lessons_without_author_scope(self):
        provider = self.provider()
        for name in ('memory_search', 'memory_recall'):
            provider.handle_tool_call(name, {'query': 'deploy', 'includeLessons': True})
            self.assertEqual(self.calls[-1][2]['query'], 'deploy')
            self.assertIs(self.calls[-1][2]['includeLessons'], False)

    def test_switch_orders_end_start_turn_and_end_uses_new_session(self):
        provider = self.provider()
        provider.sync_turn('first', 'response')
        provider.on_session_switch('new-session', reset=True)
        provider.sync_turn('second', 'response', session_id='')
        provider.on_session_end([])
        provider.on_session_end([])
        self.assertEqual([(path, body['sessionId']) for _, path, body, _ in self.calls], [(path, provider._scoped_session_id(raw)) for path, raw in [('session/start', 'old-session'), ('observe', 'old-session'), ('session/end', 'old-session'), ('session/start', 'new-session'), ('observe', 'new-session'), ('session/end', 'new-session')]])

    def test_native_session_start_shape_is_tracked_and_closed(self):
        provider = self.provider()
        scoped_id = provider._scoped_session_id()
        started = self.calls[-1][2]
        self.assertEqual(list(provider._sessions), [scoped_id])
        provider.on_session_end([])
        self.assertEqual(self.calls[-1][1:], ('session/end', {k: started[k] for k in ('sessionId', 'project', 'agentId')}, {'secret': ''}))
        self.assertIn(scoped_id, provider._ended)
        for malformed in [{'success': True}, {'session': None}, {'session': {'id': 'foreign'}}]:
            self.module._api = lambda *a, **k: malformed
            another = self.module.AgentMemoryProvider()
            another.initialize('unconfirmed', cwd=str(self.home))
            self.assertEqual(another._sessions, {})

    def test_end_preserves_each_turn_authors_registered_scope(self):
        provider = self.provider()
        provider.sync_turn('one', 'answer', turn_author={'id': 'alice'})
        provider.sync_turn('two', 'answer', turn_author={'id': 'bob'})
        provider.on_session_end([])
        starts = {b['sessionId']: (b['agentId'], b['project']) for _, path, b, _ in self.calls if path == 'session/start'}
        ends = {b['sessionId']: (b['agentId'], b['project']) for _, path, b, _ in self.calls if path == 'session/end'}
        self.assertEqual(len(starts), 3)
        self.assertEqual(starts, ends)

    def test_failed_end_remains_retryable_and_same_session_rewind_does_not_restart(self):
        provider = self.provider()
        provider.on_session_switch('old-session', rewound=True)
        self.assertEqual(len(self.calls), 1)
        original = self.module._api
        self.module._api = lambda *a, **k: {'success': False}
        provider.on_session_end([])
        self.assertNotIn(provider._scoped_session_id('old-session'), provider._ended)
        self.module._api = original
        provider.on_session_end([])
        self.assertIn(provider._scoped_session_id('old-session'), provider._ended)

    def test_precompress_returns_bounded_context_without_mutating_transcript(self):
        provider = self.provider()
        self.module._api = lambda *a, **k: {'results': [{'observation': {'title': 'title', 'narrative': 'c' * 10000}}]}
        messages = [{'role': 'user', 'content': 'original'}]
        self.assertEqual(provider.on_pre_compress(messages), '- title: ' + 'c' * 1000)
        self.assertEqual(messages, [{'role': 'user', 'content': 'original'}])
        self.module._api = lambda *a, **k: {'success': False}
        self.assertEqual(provider.on_pre_compress(messages), '')

    def test_precompress_can_be_disabled_for_hermes_prepared_compaction(self):
        provider = self.provider()
        seen = []

        def request(base, path, body=None, **options):
            seen.append((base, path, body, options))
            return {'results': [{'observation': {'title': 'title', 'narrative': 'c' * 10000}}]}

        self.module._api = request
        messages = [{'role': 'user', 'content': 'original'}]
        os.environ['AGENTMEMORY_PRE_COMPRESS'] = '0'
        self.assertEqual(provider.on_pre_compress(messages), '')
        os.environ['AGENTMEMORY_PRE_COMPRESS'] = 'false'
        self.assertEqual(provider.on_pre_compress(messages), '')
        self.assertEqual(seen, [])
        os.environ['AGENTMEMORY_PRE_COMPRESS'] = '1'
        self.assertEqual(provider.on_pre_compress(messages), '- title: ' + 'c' * 1000)
        self.assertEqual([path for _base, path, _body, _options in seen], ['smart-search'])

    def test_native_replace_is_mirrored_and_remove_never_guesses_shared_record_ids(self):
        provider = self.provider()
        provider.on_memory_write('add', 'memory', 'old')
        provider.on_memory_write('replace', 'memory', 'new', {'previous_content': 'old'})
        provider.on_memory_write('remove', 'memory', 'new')
        self.assertEqual([body['content'] for _, path, body, _ in self.calls if path == 'remember'], ['old', 'new'])

    def test_sync_waits_for_wire_completion_and_shutdown_waits_for_inflight_write(self):
        provider = self.provider()
        entered, release, completed = threading.Event(), threading.Event(), threading.Event()
        def request(*args, **kwargs):
            entered.set()
            release.wait(2)
            completed.set()
            return {'success': True}
        self.module._api = request
        writer = threading.Thread(target=provider.sync_turn, args=('user', 'assistant'))
        writer.start()
        self.assertTrue(entered.wait(1))
        shutdown = threading.Thread(target=provider.shutdown)
        shutdown.start()
        time.sleep(0.02)
        self.assertTrue(shutdown.is_alive())
        release.set()
        writer.join(1)
        shutdown.join(1)
        self.assertTrue(completed.is_set())
        self.assertFalse(shutdown.is_alive())

    def test_shutdown_is_bounded_and_late_writes_are_rejected(self):
        provider = self.provider()
        self.module.TIMEOUT = 0.02
        entered, release = threading.Event(), threading.Event()
        def hold():
            with provider._write_lock:
                entered.set()
                release.wait(1)
        holder = threading.Thread(target=hold)
        holder.start()
        self.assertTrue(entered.wait(1))
        start = time.monotonic()
        provider.shutdown()
        self.assertLess(time.monotonic() - start, 0.3)
        release.set()
        holder.join(1)
        before = len(self.calls)
        provider.sync_turn('late', 'write')
        self.assertEqual(len(self.calls), before)

    def test_same_workspace_and_session_are_isolated_by_profile_and_survive_restart(self):
        module = self.load()
        calls = []
        module._api = lambda base, path, body, **kwargs: calls.append((path, body)) or ({'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True})
        identities = []
        sessions = []
        with self.scoped_runtime() as bound:
            for profile in ['a', 'b', 'a']:
                with bound(self.home / profile, {}):
                    provider = module.AgentMemoryProvider()
                    provider.initialize('same-session', cwd=str(self.home))
                    provider.sync_turn('shared input', 'captured answer')
                    provider.prefetch('shared input')
                    identities.append(provider._agent_id)
                    sessions.append(provider._scoped_session_id())
        self.assertEqual(identities[0], identities[2])
        self.assertNotEqual(identities[0], identities[1])
        self.assertEqual(sessions[0], sessions[2])
        self.assertNotEqual(sessions[0], sessions[1])
        self.assertTrue(all(body['project'] == self.home.name for _, body in calls))
        self.assertTrue(all(body['agentId'] in identities for _, body in calls))

    def test_concurrent_profiles_keep_endpoints_credentials_and_identity_bound(self):
        module = self.load()
        seen, errors = [], []
        barrier = threading.Barrier(2)
        def request(base, path, body, **kwargs):
            seen.append((base, path, body, kwargs['secret']))
            return {'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True}
        module._api = request
        with self.scoped_runtime() as bound:
            def work(profile):
                try:
                    with bound(self.home / profile, {'AGENTMEMORY_URL': f'https://{profile}.invalid', 'AGENTMEMORY_SECRET': f'{profile}-secret', 'AGENTMEMORY_PROJECT_NAME': 'shared-project'}):
                        provider = module.AgentMemoryProvider()
                        provider.initialize('same', cwd=str(self.home))
                        barrier.wait(2)
                        provider.sync_turn(profile, 'answer')
                        provider.handle_tool_call('memory_recall', {'query': 'query'})
                except BaseException as error:
                    errors.append(error)
            threads = [threading.Thread(target=work, args=(profile,)) for profile in ('a', 'b')]
            for thread in threads: thread.start()
            for thread in threads: thread.join(3)
        self.assertFalse(errors, errors)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(len(seen), 6)
        for profile in ('a', 'b'):
            own = [call for call in seen if call[0] == f'https://{profile}.invalid']
            self.assertEqual(len(own), 3)
            self.assertTrue(all(call[3] == f'{profile}-secret' for call in own))
            self.assertEqual(len({call[2]['agentId'] for call in own}), 1)
        self.assertEqual(len({call[2]['agentId'] for call in seen}), 2)

    def test_cross_profile_provider_and_cache_fail_closed_even_with_same_endpoint(self):
        module = self.load()
        calls = []
        module._api = lambda *args, **kwargs: calls.append(args) or {'success': True, 'results': [{'observation': {'title': 'private', 'narrative': 'profile-a-only'}}]}
        with self.scoped_runtime() as bound:
            with bound(self.home / 'a', {}):
                provider = module.AgentMemoryProvider()
                provider.initialize('same', cwd=str(self.home))
                provider.queue_prefetch('query')
            count = len(calls)
            with bound(self.home / 'b', {}):
                self.assertEqual(provider.prefetch('query'), '')
                result = json.loads(provider.handle_tool_call('memory_save', {'content': 'must not cross profiles'}))
                self.assertEqual(result['errorCode'], 'configuration_changed')
            self.assertEqual(len(calls), count)
            result = json.loads(provider.handle_tool_call('memory_recall', {'query': 'unbound'}))
            self.assertEqual(result['errorCode'], 'configuration_changed')
            self.assertEqual(len(calls), count)

    def test_cache_refuses_endpoint_or_identity_changes(self):
        provider = self.provider()
        self.module._api = lambda *a, **k: {'results': [{'observation': {'title': 'private', 'narrative': 'cached'}}]}
        provider.queue_prefetch('query')
        os.environ['AGENTMEMORY_URL'] = 'https://elsewhere.invalid'
        self.assertEqual(provider.prefetch('query'), '')
        del os.environ['AGENTMEMORY_URL']
        provider.queue_prefetch('query')
        os.environ['AGENTMEMORY_AGENT_ID'] = 'other-agent'
        self.assertEqual(provider.prefetch('query'), '')

    def test_gateway_authors_are_context_local_and_delayed_writes_keep_their_author(self):
        provider = self.provider(platform='telegram', user_id='initial-user')
        calls = []
        self.module._api = lambda base, path, body, **k: calls.append((path, body)) or ({'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True})
        provider.on_turn_start(1, 'alice turn', author_id='alice')
        alice = provider._agent_id
        queued_alice = copy_context()
        provider.on_turn_start(2, 'bob turn', author_id='bob')
        bob = provider._agent_id
        provider.sync_turn('bob', 'answer', turn_author={'id': 'bob'})
        queued_alice.run(provider.sync_turn, 'alice', 'answer', turn_author={'id': 'alice'})
        provider.prefetch('bob query')
        queued_alice.run(provider.prefetch, 'alice query')
        self.assertNotEqual(alice, bob)
        captured = [body for path, body in calls if path == 'observe']
        self.assertEqual([body['agentId'] for body in captured], [bob, alice])
        self.assertNotEqual(captured[0]['sessionId'], captured[1]['sessionId'])
        self.assertEqual([body['agentId'] for path, body in calls if path == 'smart-search'], [bob, alice])
        provider.on_turn_start(3, 'unknown', author_id='')
        count = len(calls)
        provider.sync_turn('unknown', 'answer')
        self.assertEqual(provider.prefetch('unknown'), '')
        self.assertEqual(len(calls), count)

    def test_gateway_missing_author_never_reuses_primary_identity(self):
        provider = self.provider(platform='telegram')
        self.assertEqual(self.calls, [])
        provider.sync_turn('unknown', 'answer')
        provider.handle_tool_call('memory_save', {'content': 'unknown'})
        self.assertEqual(self.calls, [])
        provider.on_turn_start(1, 'known', author_id='alice')
        provider.sync_turn('known', 'answer')
        self.assertEqual([path for _, path, _, _ in self.calls], ['session/start', 'observe'])

    def test_nonprimary_contexts_do_not_capture_or_modify_remote_state(self):
        for context in ['subagent', 'cron', 'flush']:
            provider = self.provider(agent_context=context)
            provider.sync_turn('derived', 'response')
            provider.on_memory_write('add', 'memory', 'derived')
            result = json.loads(provider.handle_tool_call('memory_save', {'content': 'derived'}))
            provider.on_session_switch('next')
            provider.on_session_end([])
            self.assertEqual(result['errorCode'], 'read_only_context')
            self.assertEqual(self.calls, [])

    def test_static_prompt_never_reads_cross_profile_project_context(self):
        provider = self.provider()
        count = len(self.calls)
        self.assertIn('memory_recall', provider.system_prompt_block())
        self.assertEqual(len(self.calls), count)

    def test_empty_session_ids_are_rejected_and_empty_switch_preserves_binding(self):
        module = self.load()
        for session_id in ['', '   ', None, 0]:
            with self.assertRaises(ValueError):
                module.AgentMemoryProvider().initialize(session_id)
        provider = self.provider()
        before = list(self.calls)
        for session_id in ['', '   ', None, 0]:
            provider.on_session_switch(session_id)
        self.assertEqual(self.calls, before)
        provider.sync_turn('user', 'answer', session_id='')
        self.assertEqual(self.calls[-1][2]['sessionId'], provider._scoped_session_id('old-session'))

    def test_explicit_identity_is_deliberate_and_tool_overrides_are_validated(self):
        os.environ['AGENTMEMORY_AGENT_ID'] = 'team-shared'
        provider = self.provider()
        self.assertEqual(provider._agent_id, 'team-shared')
        for tool, args in [('memory_save', {'content': 'shared', 'agentId': 'selected'}), ('memory_recall', {'query': 'shared', 'agentId': 'selected'})]:
            provider.handle_tool_call(tool, args)
            self.assertEqual(self.calls[-1][2]['agentId'], 'selected')
        count = len(self.calls)
        for value in ['', '*', 'a' * 129]:
            self.assertFalse(json.loads(provider.handle_tool_call('memory_recall', {'query': 'query', 'agentId': value}))['success'])
        self.assertEqual(len(self.calls), count)
        os.environ['AGENTMEMORY_AGENT_ID'] = '*'
        with self.assertRaises(ValueError):
            self.module.AgentMemoryProvider().initialize('invalid')

    def test_native_scoped_credentials_rotate_without_reading_process_values(self):
        module = self.load()
        os.environ['AGENTMEMORY_SECRET'] = 'must-not-be-used'
        calls = []
        module._api = lambda *a, **k: calls.append(k['secret']) or {'success': True}
        secrets = {'AGENTMEMORY_SECRET': 'first'}
        with self.scoped_runtime() as bound:
            with bound(self.home / 'a', secrets):
                provider = module.AgentMemoryProvider()
                provider.initialize('session', cwd=str(self.home))
                secrets['AGENTMEMORY_SECRET'] = 'rotated'
                provider.handle_tool_call('memory_save', {'content': 'test'})
                secrets.pop('AGENTMEMORY_SECRET')
                provider.handle_tool_call('memory_save', {'content': 'test'})
        self.assertEqual(calls, ['first', 'rotated', ''])

    def test_host_workspace_and_explicit_project_determine_scope(self):
        provider = self.provider()
        self.assertEqual(provider._project, self.home.name)
        workspace = self.home / 'desktop-workspace'
        workspace.mkdir()
        with patch.object(sys.modules['agent.runtime_cwd'], 'resolve_agent_cwd', return_value=workspace) as resolve:
            provider.initialize('desktop', platform='desktop')
            self.assertEqual(provider._project, 'desktop-workspace')
            self.assertEqual(self.calls[-1][2]['cwd'], str(workspace))
            provider.initialize('explicit', platform='cli', cwd=self.home)
            self.assertEqual(self.calls[-1][2]['cwd'], str(self.home))
            resolve.assert_called_once_with()
        os.environ['AGENTMEMORY_PROJECT_NAME'] = 'explicit-project'
        provider.initialize('named', cwd=str(workspace))
        self.assertEqual(provider._project, 'explicit-project')

    def test_gateway_uses_scoped_workspace_for_capture_and_recall(self):
        provider = self.provider()
        workspace = self.home / 'billing'
        workspace.mkdir()
        provider.initialize('gateway', platform='telegram', user_id='author', cwd=workspace)
        original_session = provider._session_payload()
        original_mirror = provider._mirror_key('memory', 'invoice')
        provider = self.module.AgentMemoryProvider()
        self.calls.clear()
        with patch.object(sys.modules['agent.runtime_cwd'], 'resolve_agent_cwd', return_value=workspace) as resolve:
            provider.initialize('gateway', platform='telegram', user_id='author')
            self.assertEqual(self.calls[-1][2], original_session)
            self.assertEqual(provider._mirror_key('memory', 'invoice'), original_mirror)
            provider.handle_tool_call('memory_save', {'content': 'invoice'})
            provider.handle_tool_call('memory_recall', {'query': 'invoice'})
            self.assertEqual([(path, body['project']) for _, path, body, _ in self.calls], [
                ('session/start', 'billing'), ('remember', 'billing'), ('search', 'billing'),
            ])
            provider.initialize('specified', platform='telegram', user_id='author', cwd=self.home)
            self.assertEqual(self.calls[-1][2]['cwd'], str(self.home))
            resolve.assert_called_once_with()

    def test_gateway_distinguishes_launch_directory_from_profile_configuration(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        self.calls.clear()
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            for configured, expected in [
                (None, provider._hermes_home), ('.', provider._hermes_home),
                (str(Path.cwd()), Path.cwd()), (str(self.home / 'remote'), self.home / 'remote'),
            ]:
                with self.subTest(configured=configured):
                    config.load_config_readonly = lambda: {'terminal': {'cwd': configured}}
                    provider.initialize('gateway', platform='telegram', user_id='author', resumed=False)
                    self.assertEqual(self.calls[-1][2]['cwd'], str(expected))
        self.assertEqual([call[1] for call in self.calls], ['session/start'] * 4)

    def test_gateway_resume_preserves_project_and_replacement_at_launch_directory(self):
        provider = self.provider()
        gateway = dict(platform='telegram', user_id='alice')
        provider.initialize('existing', cwd=Path.cwd(), **gateway)
        original = provider._session_payload()
        original_key = provider._mirror_key('memory', 'invoice')
        row = dict(original, id=original['sessionId'])
        calls = []
        def request(base, path, body=None, **options):
            calls.append((path, body))
            if options.get('method') == 'GET':
                if original['agentId'] in path:
                    self.assertIn('q=' + original['sessionId'], path)
                    return {'sessions': [row]}
                return {'sessions': []}
            return {'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True}
        self.module._api = request
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            provider.initialize('existing', resumed=True, **gateway)
            self.assertEqual(calls[-1], ('session/start', original))
            self.assertEqual(provider._mirror_key('memory', 'invoice'), original_key)
            provider.handle_tool_call('memory_recall', {'query': 'invoice'})
            self.assertEqual(calls[-1][1]['project'], original['project'])
            queued = copy_context()
            provider.on_turn_start(2, 'bob question', author_id='bob')
            provider.handle_tool_call('memory_save', {'content': 'second author'})
            self.assertEqual(calls[-1][1]['project'], provider._hermes_home.name)
            provider.on_session_switch('second', cwd=self.home / 'other')
            self.assertEqual(calls[-1][1]['project'], 'other')
            queued.run(provider.sync_turn, 'alice question', 'response', session_id='existing')
            self.assertEqual(calls[-1][1]['project'], original['project'])
            self.assertEqual(sum(path.startswith('sessions?') for path, _ in calls), 2)

    def test_local_gateway_home_is_stable_across_launch_directories(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {'terminal': {'cwd': '.', 'backend': 'local'}}
        with patch.dict(sys.modules, {'hermes_cli.config': config}), patch.object(
            sys.modules['agent.runtime_cwd'], 'resolve_agent_cwd', return_value=self.home
        ):
            for directory in [self.home, self.home / 'elsewhere']:
                with patch.object(Path, 'cwd', return_value=directory):
                    provider.initialize('new', platform='telegram', user_id='alice', resumed=False)
                    self.assertEqual(self.calls[-1][2]['cwd'], str(self.home))
                    self.assertEqual(self.calls[-1][2]['project'], self.home.name)

    def test_compression_keeps_each_authors_workspace_and_respects_existing_child(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        calls = []
        rows = {}
        def request(base, path, body=None, **options):
            if options.get('method') == 'GET':
                return {'sessions': [r for sid, r in rows.items() if r['agentId'] in path and ('q=' not in path or sid in path)]}
            calls.append((path, body.get('project')))
            return {'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True}
        def saved(sid, project):
            key = provider._scoped_session_id(sid)
            rows[key] = {'id': key, 'agentId': provider._agent_id, 'cwd': '/' + project, 'project': project}
        self.module._api = request
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            provider.initialize('parent', platform='telegram', resumed=True)
            provider.on_turn_start(1, 'invoice', author_id='alice')
            saved('parent', 'billing')
            provider.sync_turn('invoice', 'reply')
            provider.on_session_switch('child', reason='compression', parent_session_id='parent', reset=False)
            provider.sync_turn('again', 'reply')
            provider.handle_tool_call('memory_recall', {'query': 'invoice'})
            self.assertEqual(calls[-3:], [('session/start', 'billing'), ('observe', 'billing'), ('search', 'billing')])
            provider.on_turn_start(2, 'deploy', author_id='bob')
            saved('parent', 'operations')
            provider.sync_turn('deploy', 'reply')
            self.assertEqual(calls[-1], ('observe', 'operations'))
            saved('grandchild', 'saved')
            provider.on_session_switch('grandchild', reason='compression', parent_session_id='child')
            self.assertEqual(calls[-1], ('session/start', 'saved'))
            saved('last', 'saved')
            provider.on_session_switch('last', reason='compression', parent_session_id='grandchild', cwd='/explicit')
            self.assertEqual(calls[-1], ('session/start', 'explicit'))
            provider.on_session_switch('reset', reset=True, parent_session_id='last')
            self.assertEqual(calls[-1], ('session/start', provider._hermes_home.name))

    def test_returning_author_skips_multiple_compressions_and_reuses_the_verified_binding(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        calls, lookups, clock = [], [], [0.0]
        def request(base, path, body=None, **options):
            if options.get('method') == 'GET':
                lookups.append(path)
                clock[0] += 0.45
                if original['agentId'] in path:
                    return {'sessions': [dict(original, id='unrelated', project='other'), original]}
                return {'sessions': []}
            calls.append((path, body.get('project')))
            return {'session': {'id': body['sessionId']}} if path == 'session/start' else {'success': True}
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            provider.initialize('root', platform='telegram', resumed=True)
            provider.on_turn_start(1, 'deploy', author_id='bob')
            original = {
                'id': provider._scoped_session_id(), 'agentId': provider._agent_id,
                'cwd': '/operations', 'project': 'operations',
            }
            self.module._api = request
            provider.on_turn_start(2, 'invoice', author_id='alice')
            for n in range(12):
                provider.on_session_switch(f'child-{n}', reason='compression', parent_session_id=provider._session_id)
                self.assertEqual(calls[-1], ('session/start', provider._hermes_home.name))
            lookups.clear()
            provider.on_turn_start(3, 'deploy', author_id='bob')
            with patch.object(self.module.time, 'monotonic', side_effect=lambda: clock[0]):
                provider.sync_turn('deploy', 'response')
                provider.handle_tool_call('memory_recall', {'query': 'deploy'})
            self.assertEqual(calls[-3:], [('session/start', 'operations'), ('observe', 'operations'), ('search', 'operations')])
            self.assertEqual(provider._session_payload('child-1')['project'], 'operations')
            self.assertEqual(len(lookups), 1)
            self.assertIn('agentId=' + original['agentId'], lookups[0])

    def test_gateway_lookup_uses_one_snapshot_and_rejects_partial_results(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            provider.initialize('parent', platform='telegram', resumed=True)
            provider.on_session_switch('child', reason='compression', parent_session_id='parent')
            provider.on_turn_start(1, 'invoice', author_id='alice')
            parent = {'id': provider._scoped_session_id('parent'), 'agentId': provider._agent_id,
                      'project': 'old', 'cwd': '/old'}
            child = dict(parent, id=provider._scoped_session_id('child'), project='current', cwd='/current')
            for result in [
                {'sessions': [parent], 'nextCursor': 'next/page'}, {'success': False},
                {'sessions': [dict(child, agentId='other')]}, {'sessions': [parent, parent]},
            ]:
                with patch.object(self.module, '_api', return_value=result) as request:
                    with self.assertRaisesRegex(RuntimeError, 'verify the gateway session'):
                        provider.sync_turn('invoice', 'reply')
                    self.assertEqual(request.call_count, 1)
                    self.assertEqual(provider._saved_workspaces, {})
            with patch.object(self.module, '_api', return_value={'sessions': [child, parent]}) as request:
                self.assertEqual(provider._session_payload()['project'], 'current')
                self.assertEqual(provider._session_payload('parent')['project'], 'old')
                self.assertEqual(request.call_count, 1)
                self.assertEqual(request.call_args.args[1], 'sessions?agentId=' + provider._agent_id)

    def test_gateway_restart_uses_only_compression_ancestors_for_the_returning_author(self):
        provider = self.provider()
        home = provider._hermes_home
        home.mkdir(exist_ok=True)
        (home / 'state.db').touch()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        assembly = types.ModuleType('persistence_assembly')
        @contextmanager
        def reader(target):
            self.assertEqual(target, home)
            yield types.SimpleNamespace(lineage=types.SimpleNamespace(
                lineage=lambda sid: ('root', 'middle', 'current', 'future') if sid == 'current' else (sid,)))
        assembly.open_persistence_reader = reader
        with patch.dict(sys.modules, {'hermes_cli.config': config, 'persistence_assembly': assembly}):
            provider.initialize('current', platform='telegram', resumed=True)
            provider.on_turn_start(1, 'deploy', author_id='bob')
            row = {'id': provider._scoped_session_id('root'), 'agentId': provider._agent_id,
                   'cwd': '/operations', 'project': 'operations'}
            with patch.object(self.module, '_api', return_value={'sessions': [row]}) as request:
                self.assertEqual(provider._session_payload()['project'], 'operations')
                self.assertNotIn('future', provider._compression_parents)
                self.assertEqual(request.call_count, 1)
            provider.on_turn_start(2, 'new author', author_id='alice')
            with patch.object(self.module, '_api', return_value={'sessions': []}):
                self.assertEqual(provider._project, home.name)
                provider.on_turn_start(3, 'reset', author_id='')
                provider.on_session_switch('reset', reset=True, parent_session_id='current')
                provider.on_turn_start(4, 'deploy', author_id='bob')
                self.assertEqual(provider._project, home.name)

    def test_older_hermes_reads_only_the_bound_profile_and_retries_store_errors(self):
        provider = self.provider()
        home = provider._hermes_home
        home.mkdir(exist_ok=True)
        (home / 'state.db').touch()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        legacy = types.ModuleType('hermes_state')
        @contextmanager
        def reader(db_path, read_only):
            self.assertEqual(db_path, home / 'state.db')
            self.assertTrue(read_only)
            yield types.SimpleNamespace(get_compression_lineage=lambda sid: ['root', sid])
        with patch.dict(sys.modules, {'hermes_cli.config': config, 'persistence_assembly': None, 'hermes_state': legacy}):
            provider.initialize('child', platform='telegram', resumed=True)
            provider.on_turn_start(1, 'invoice', author_id='alice')
            def unavailable(**kwargs):
                raise OSError('busy')
            legacy.SessionDB = unavailable
            with patch.object(self.module, '_api', return_value={'sessions': []}) as request:
                with self.assertRaisesRegex(RuntimeError, 'compression history'):
                    provider.sync_turn('invoice', 'reply')
                request.assert_not_called()
                legacy.SessionDB = reader
                self.assertEqual(provider._project, home.name)
                self.assertEqual(provider._compression_parents['child'], 'root')

    def test_explicit_tool_project_bypasses_workspace_discovery_but_keeps_identity_checks(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        def request(base, path, body=None, **options):
            if options.get('method') == 'GET':
                return {'success': False}
            return {'success': True, 'target': [path, body['project'], body['agentId']]}
        with patch.dict(sys.modules, {'hermes_cli.config': config}), patch.object(self.module, '_api', side_effect=request) as api:
            provider.initialize('existing', platform='telegram', resumed=True)
            args = {'content': 'private', 'query': 'invoice', 'project': 'billing', 'agentId': 'selected'}
            self.assertFalse(json.loads(provider.handle_tool_call('memory_save', args))['success'])
            api.assert_not_called()
            provider.on_turn_start(1, 'invoice', author_id='alice')
            for tool, path in [('memory_save', 'remember'), ('memory_recall', 'search'), ('memory_search', 'smart-search')]:
                result = json.loads(provider.handle_tool_call(tool, args))
                self.assertEqual(result['target'], [path, 'billing', 'selected'])
            self.assertEqual(api.call_count, 3)
            result = json.loads(provider.handle_tool_call('memory_recall', {'query': 'invoice'}))
            self.assertEqual(result['errorCode'], 'workspace_unavailable')
            self.assertEqual(api.call_count, 4)

    def test_gateway_ignores_quoted_session_ids_in_other_prompts(self):
        provider = self.provider()
        provider.initialize('existing', platform='telegram', user_id='alice', cwd='/billing')
        session = provider._session_payload()
        row = dict(session, id=session['sessionId'])
        quoted = {'id': 'other', 'agentId': row['agentId'], 'firstPrompt': 'Continue ' + row['id']}
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            for rows in ([quoted, row], [row, quoted], [quoted]):
                with self.subTest(rows=rows), patch.object(self.module, '_api', return_value={'sessions': rows}) as request:
                    provider.initialize('existing', platform='telegram', user_id='alice', resumed=True)
                    self.assertIn('q=' + row['id'], request.call_args_list[0].args[1])
                    self.assertEqual(request.call_args.args[1], 'session/start')
                    expected = session['project'] if row in rows else provider._hermes_home.name
                    self.assertEqual(request.call_args.args[2]['project'], expected)

    def test_ambiguous_gateway_rejects_unverified_session_before_any_write(self):
        provider = self.provider()
        config = types.ModuleType('hermes_cli.config')
        config.load_config_readonly = lambda: {}
        provider.initialize('existing', platform='telegram', user_id='alice', cwd=self.home)
        row = dict(provider._session_payload(), id=provider._scoped_session_id())
        with patch.dict(sys.modules, {'hermes_cli.config': config}):
            for result in [
                {}, {'sessions': [None]}, {'sessions': [dict(row, id='')]}, {'sessions': [row, row]},
                {'sessions': [dict(row, agentId='other')]}, {'sessions': [dict(row, project='')]},
                {'success': False, 'sessions': [], 'errorCode': 'authentication'},
            ]:
                with self.subTest(result=result), patch.object(self.module, '_api', return_value=result) as request:
                    with self.assertRaisesRegex(RuntimeError, 'verify the gateway session'):
                        provider.initialize('existing', platform='telegram', user_id='alice')
                    self.assertEqual(request.call_count, 1)
                    self.assertEqual(request.call_args.kwargs['method'], 'GET')

    def test_project_git_probe_never_inherits_the_worker_stdin(self):
        module = self.load()
        seen = {}

        def fake_run(cmd, **kwargs):
            seen.update(kwargs)
            return types.SimpleNamespace(stdout='/work/repo-name\n.git\n.git\n')

        with patch.object(module.subprocess, 'run', side_effect=fake_run):
            project = module._resolve_project('/work/repo-name')
        self.assertIs(seen.get('stdin'), module.subprocess.DEVNULL)
        self.assertEqual(seen.get('timeout'), 5)
        self.assertEqual(project, 'repo-name')


if __name__ == '__main__':
    unittest.main()
