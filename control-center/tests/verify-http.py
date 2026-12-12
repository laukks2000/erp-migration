#!/usr/bin/env python3
"""Read-only workspace checks. A signed-in run creates and then closes one ordinary login session."""
import argparse
import getpass
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request


class VerificationError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def json_type(value):
    return {dict: 'object', list: 'array', str: 'string', bool: 'boolean',
            int: 'number', float: 'number', type(None): 'null'}[type(value)]


class Portal:
    def __init__(self, origin):
        uri = urllib.parse.urlsplit(origin)
        require(uri.scheme == 'https' and uri.hostname and not uri.username and not uri.password
                and uri.path in ('', '/') and not uri.query and not uri.fragment,
                'Supply an HTTPS origin with no path, query, fragment or credentials.')
        self.origin = origin.rstrip('/')
        self.client = urllib.request.build_opener(
            NoRedirect(), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(self, path, expected, payload=None):
        headers = {'Accept': 'application/json'}
        content = None
        if payload is not None:
            headers.update({'Content-Type': 'application/json', 'Origin': self.origin})
            content = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(self.origin + path, data=content, headers=headers)
        try:
            response = self.client.open(req, timeout=90)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            code = response.status
            require(code in expected, f'{path} returned HTTP {code}; expected {sorted(expected)}.')
            if code == 204:
                return None
            require(response.headers.get_content_type() == 'application/json', f'{path} returned non-JSON content.')
            try:
                return json.load(response)
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                raise VerificationError(f'{path} returned malformed JSON.') from error


def verify(portal, username):
    require(portal.request('/api/health', {200}).get('status') == 'ok', 'Health did not report ok.')
    portal.request('/api/me', {401})
    portal.request('/api/workspace', {401})
    print('Public health OK. Anonymous identity and workspace access both require sign-in.')
    if not username:
        return

    password = getpass.getpass('AIRPC password (hidden): ')
    try:
        portal.request('/api/login', {200}, {'username': username, 'password': password})
    finally:
        password = None
    try:
        identity = portal.request('/api/me', {200})
        role = identity.get('role') if isinstance(identity, dict) else None
        require(role in ('operator', 'staff'), 'Unknown role returned by /api/me.')
        print('Verified role:', role, flush=True)
        snapshot = portal.request('/api/workspace', {200})
        collections = ('customers', 'staff', 'connections', 'pipelines', 'runs')
        if not isinstance(snapshot, dict) or not all(isinstance(snapshot.get(k), list) for k in collections):
            fields = snapshot if isinstance(snapshot, dict) else {}
            shape = ', '.join(f"{k}={json_type(fields[k]) if k in fields else 'missing'}" for k in collections)
            raise VerificationError(f'/api/workspace returned HTTP 200 with root={json_type(snapshot)}, {shape}. '
                                    'Expected an object with five arrays.')
        print('Database snapshot counts:', ', '.join(f'{k}={len(snapshot[k])}' for k in collections))
        if role == 'staff':
            customer = identity.get('customerId')
            require(isinstance(customer, str) and customer and not snapshot['staff'] and not snapshot['connections'],
                    'A staff response contains operator data or has no verified customer.')
            permitted_ids = {p['id'] for p in snapshot['pipelines']}
            require(all(c['id'] == customer for c in snapshot['customers']) and
                    all(p['customerId'] == customer and p['approved'] is True for p in snapshot['pipelines']) and
                    all(r['customerId'] == customer and r['pipelineId'] in permitted_ids for r in snapshot['runs']),
                    'Staff snapshot contains unapproved or out-of-scope records.')
        if snapshot['pipelines']:
            pid = snapshot['pipelines'][0]['id']
            require(isinstance(pid, str) and pid.isascii() and pid.isdecimal(), 'Invalid pipeline ID returned by SQL.')
            base = f'/api/workspace/pipelines/{pid}'
            if role == 'staff':
                portal.request(base + '/config', {403, 404})
                portal.request(base + '/log?from=0', {403, 404})
                print('Operator-only configuration and raw logs are denied to this staff session.')
            else:
                config = portal.request(base + '/config', {200})
                require(isinstance(config.get('settings'), dict) and isinstance(config.get('modules'), dict)
                        and config.get('runnerConnected') is False, 'Unexpected pipeline setup contract or runner state.')
                log = portal.request(base + '/log?from=0', {200})
                require(isinstance(log.get('lines'), list) and isinstance(log.get('next'), (int, str))
                        and isinstance(log.get('running'), bool) and log.get('runnerConnected') is False,
                        'Unexpected run-log contract or runner state.')
                print('Database pipeline setup and log responses verified. Runner remains disconnected.')
        else:
            print('Pipeline array is empty. No real pipeline is available for a setup or log read.')
    finally:
        portal.request('/api/logout', {204}, {})
    portal.request('/api/me', {401})
    print('Sign-out verified.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin', help='e.g. https://airpc.my')
    parser.add_argument('--username', help='optional existing operator or staff username; password is prompted privately')
    args = parser.parse_args()
    try:
        verify(Portal(args.origin), args.username)
    except (VerificationError, urllib.error.URLError, TimeoutError, ValueError, KeyError, AttributeError, EOFError) as error:
        print('Verification failed:', error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
