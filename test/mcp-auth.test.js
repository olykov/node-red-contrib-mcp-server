'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const httpMock = require('./helpers/fetch-mock');
const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = require('jose');
const {
    authorizeMetadata,
    beginAuthorization,
    clientMetadata,
    completeAuthorization,
    exchangeClientCode,
    isPrivateHost,
    oidcDiscovery,
    protectedResourceMetadata,
    sha256Base64Url,
    verifyIdToken,
    hashToken,
    bindingCookieName
} = require('../lib/mcp-auth');
const VERIFIER = 'test-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
const cookieOf = res => (res.cookies || []).map(cookie => cookie.split(';')[0]).join('; ');

function mockRes() {
    return {
        statusCode: 200,
        body: undefined,
        location: '',
        cookies: [],
        append(name, value) { if (name === 'Set-Cookie') this.cookies.push(value); return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        redirect(location) { this.location = location; return this; }
    };
}

function authNodeWithCode(record) {
    const state = { code: record, deleted: false, access: null };
    return {
        id: 'auth-1', oauthSlug: 'test-login',
        accessTokenTtl: 3600,
        readCode: async code => code === 'valid-code' ? state.code : null,
        consumeCode: async code => {
            if (code !== 'valid-code' || state.deleted) return null;
            state.deleted = true;
            return state.code;
        },
        deleteCode: async code => {
            if (code === 'valid-code') state.deleted = true;
        },
        writeAccessToken: async (token, claims, ttl) => {
            state.access = { token, claims, ttl };
        },
        state
    };
}

describe('mcp auth token exchange', () => {
    // MCP-KEEP-2
    it('rejects private client metadata hosts before network access', async () => {
        assert.strictEqual(isPrivateHost('127.0.0.1'), true);
        assert.strictEqual(isPrivateHost('192.168.1.10'), true);
        assert.strictEqual(isPrivateHost('client.example.test'), false);

        await assert.rejects(
            () => clientMetadata({ allowedClientHosts: 'localhost' }, 'https://localhost/metadata.json'),
            /host is not allowed/
        );
    });

    it('advertises OAuth metadata without a dynamic registration endpoint', () => {
        const req = { headers: { host: 'mcp.example.test', 'x-forwarded-proto': 'https' } };
        const node = {
            publicBaseUrl: 'https://mcp.example.test',
            serverPath: '/mcp/test',

            authConfig: { id: 'auth-1', oauthSlug: 'test-login', baseScopes: 'openid profile email' }
        };

        const authorizationServer = authorizeMetadata(req, node);
        const protectedResource = protectedResourceMetadata(req, node);

        assert.strictEqual(authorizationServer.issuer, 'https://mcp.example.test');
        assert.deepStrictEqual(authorizationServer.code_challenge_methods_supported, ['S256']);
        assert.strictEqual(authorizationServer.client_id_metadata_document_supported, true);
        assert.strictEqual(authorizationServer.authorization_response_iss_parameter_supported, true);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(authorizationServer, ['registration', 'endpoint'].join('_')), false);
        assert.deepStrictEqual(protectedResource.authorization_servers, ['https://mcp.example.test']);
        assert.strictEqual(protectedResource.resource, 'https://mcp.example.test/mcp/test');
    });

    it('uses the configured base URL identically for direct and proxied requests', () => {
        const node = { publicBaseUrl: 'https://mcp.example.test', serverPath: '/mcp/test',
            authConfig: { oauthSlug: 'test-login', baseScopes: 'openid profile email' } };
        const direct = { protocol: 'https', headers: { host: 'mcp.example.test' } };
        const proxied = { protocol: 'http', headers: { host: '127.0.0.1:8001', 'x-forwarded-proto': 'https' } };
        assert.deepStrictEqual(authorizeMetadata(direct, node), authorizeMetadata(proxied, node));
        assert.deepStrictEqual(protectedResourceMetadata(direct, node), protectedResourceMetadata(proxied, node));
        assert.equal(authorizeMetadata(direct, node).token_endpoint, 'https://mcp.example.test/oauth/test-login/token');
        assert.equal(protectedResourceMetadata(direct, node).resource, 'https://mcp.example.test/mcp/test');
    });

    it('answers with the configured URL that matches the request host and path', () => {
        const node = { publicBaseUrl: 'https://mcp.example.test', serverPath: '/mcp/test',
            additionalUrls: ['https://tail.example.test/mcp/test', 'https://mcp.example.test/internal/test'],
            authConfig: { oauthSlug: 'test-login', baseScopes: 'openid profile email' } };
        const tailnet = { headers: { host: 'tail.example.test' } };
        assert.equal(protectedResourceMetadata(tailnet, node, '/mcp/test').resource, 'https://tail.example.test/mcp/test');
        assert.deepEqual(protectedResourceMetadata(tailnet, node, '/mcp/test').authorization_servers, ['https://tail.example.test']);
        assert.equal(authorizeMetadata(tailnet, node).token_endpoint, 'https://tail.example.test/oauth/test-login/token');
        const internal = { headers: { host: 'mcp.example.test' } };
        assert.equal(protectedResourceMetadata(internal, node, '/internal/test').resource, 'https://mcp.example.test/internal/test');
        const forged = { headers: { host: 'attacker.example.test', 'x-forwarded-proto': 'http' } };
        assert.equal(protectedResourceMetadata(forged, node, '/mcp/test').resource, 'https://mcp.example.test/mcp/test');
        assert.equal(authorizeMetadata(forged, node).issuer, 'https://mcp.example.test');
    });

    it('keeps a Base URL path prefix and matches hosts with a default port or a trailing dot', () => {
        const { bearerChallenge } = require('../lib/mcp-auth');
        const node = { publicBaseUrl: 'https://h.example.test/nr', serverPath: '/mcp/a',
            additionalUrls: ['https://tail.example.test/mcp/a'], authConfig: { oauthSlug: 'test-login', baseScopes: 'openid' } };
        const primary = { path: '/mcp/a', headers: { host: 'h.example.test' } };
        assert.equal(protectedResourceMetadata(primary, node, '/mcp/a').resource, 'https://h.example.test/nr/mcp/a');
        assert.equal(authorizeMetadata(primary, node).token_endpoint, 'https://h.example.test/nr/oauth/test-login/token');
        assert.equal(bearerChallenge(primary, node), 'Bearer resource_metadata="https://h.example.test/nr/.well-known/oauth-protected-resource/mcp/a"');
        for (const host of ['tail.example.test:443', 'tail.example.test.', 'TAIL.example.test'])
            assert.equal(protectedResourceMetadata({ headers: { host } }, node, '/mcp/a').resource, 'https://tail.example.test/mcp/a', host);
    });

    it('starts sign-in for a listed additional URL and refuses an unlisted one', async () => {
        const originalGet = httpMock.get;
        httpMock.get = async url => url === 'https://client.example.test/metadata.json'
            ? { data: { client_id: url, redirect_uris: ['https://client.example.test/callback'] } }
            : { data: { issuer: 'https://issuer.example.test/oidc', authorization_endpoint: 'https://issuer.example.test/authorize',
                token_endpoint: 'https://issuer.example.test/token', userinfo_endpoint: 'https://issuer.example.test/userinfo',
                jwks_uri: 'https://issuer.example.test/jwks' } };
        const store = {};
        const node = { endpointId: 'endpoint-1', publicBaseUrl: 'https://mcp.example.test', serverPath: '/mcp/test',
            additionalUrls: ['https://tail.example.test/mcp/test'],
            authConfig: { oauthSlug: 'test-login', provider: 'oidc', issuerUrl: 'https://issuer.example.test/oidc', clientId: 'upstream-client',
                baseScopes: 'openid profile email', allowedClientHosts: 'client.example.test', writeState: async (key, value) => { store[key] = value; } } };
        const query = resource => ({ headers: { host: 'tail.example.test' }, query: { response_type: 'code', code_challenge_method: 'S256',
            code_challenge: sha256Base64Url(VERIFIER), client_id: 'https://client.example.test/metadata.json',
            redirect_uri: 'https://client.example.test/callback', state: 'client-state', scope: 'openid', resource } });
        try {
            const res = mockRes();
            await beginAuthorization(query('https://tail.example.test/mcp/test'), res, node);
            assert.equal(new URL(res.location).searchParams.get('redirect_uri'), 'https://tail.example.test/oauth/test-login/callback');
            assert.equal(Object.values(store)[0].resource, 'https://tail.example.test/mcp/test');
            const refused = mockRes();
            await beginAuthorization(query('https://other.example.test/mcp/test'), refused, node);
            assert.equal(refused.body.error, 'invalid_target');
            const withoutResource = mockRes();
            await beginAuthorization({ ...query(), headers: { host: 'tail.example.test' } }, withoutResource,
                { ...node, additionalUrls: ['https://tail.example.test/mcp/other'] });
            assert.equal(new URL(withoutResource.location).searchParams.get('redirect_uri'), 'https://tail.example.test/oauth/test-login/callback');
            assert.equal(Object.values(store).at(-1).resource, 'https://tail.example.test/mcp/other');
        } finally {
            httpMock.get = originalGet;
        }
    });

    it('bridges authorize and callback through OIDC discovery and userinfo', async () => {
        const originalGet = httpMock.get;
        const originalPost = httpMock.post;
        const { publicKey, privateKey } = await generateKeyPair('RS256');
        const publicJwk = await exportJWK(publicKey);
        publicJwk.kid = 'test-key';
        publicJwk.alg = 'RS256';
        const signIdToken = nonce => new SignJWT({ sub: 'subject-1', email: 'user@example.test', nonce })
            .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
            .setIssuer('https://issuer.example.test/oidc')
            .setAudience('upstream-client')
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey);
        const store = { state: null, code: null };
        const auth = {
            id: 'auth-1', oauthSlug: 'test-login',
            provider: 'oidc',
            issuerUrl: 'https://issuer.example.test/oidc',
            clientId: 'upstream-client',
            baseScopes: 'openid profile email',
            allowedClientHosts: 'client.example.test',
            groupClaim: 'groups',
            userClaim: 'email',
            jwks: createLocalJWKSet({ keys: [publicJwk] }),
            clientSecret: () => 'placeholder-value',
            writeState: async (state, value) => { store.state = { state, value }; },
            readState: async state => state === store.state.state ? store.state.value : null,
            deleteState: async state => { if (state === store.state.state) store.state.deleted = true; },
            writeCode: async (code, value) => { store.code = { code, value }; }
        };
        const node = {
            endpointId: 'endpoint-1',
            publicBaseUrl: 'https://mcp.example.test',
            serverPath: '/mcp/test',

            authConfig: auth
        };

        httpMock.get = async url => {
            if (url === 'https://client.example.test/metadata.json') {
                return { data: { client_id: url, redirect_uris: ['https://client.example.test/callback'] } };
            }
            if (url === 'https://issuer.example.test/oidc/.well-known/openid-configuration') {
                return { data: {
                    issuer: 'https://issuer.example.test/oidc',
                    authorization_endpoint: 'https://issuer.example.test/authorize',
                    token_endpoint: 'https://issuer.example.test/token',
                    userinfo_endpoint: 'https://issuer.example.test/userinfo',
                    jwks_uri: 'https://issuer.example.test/jwks'
                } };
            }
            if (url === 'https://issuer.example.test/userinfo') {
                return { data: { sub: 'subject-1', email: 'user@example.test', groups: ['team-a'] } };
            }
            throw new Error('Unexpected GET ' + url);
        };
        httpMock.post = async url => {
            assert.strictEqual(url, 'https://issuer.example.test/token');
            return { data: { access_token: 'placeholder-access-token', id_token: await signIdToken(store.state.value.nonce) } };
        };

        try {
            const authorizeRes = mockRes();
            await beginAuthorization({
                headers: { host: 'mcp.example.test', 'x-forwarded-proto': 'https' },
                query: {
                    response_type: 'code',
                    code_challenge_method: 'S256',
                    code_challenge: sha256Base64Url(VERIFIER),
                    client_id: 'https://client.example.test/metadata.json',
                    redirect_uri: 'https://client.example.test/callback',
                    state: 'client-state',
                    scope: 'openid profile'
                }
            }, authorizeRes, node);

            const upstreamRedirect = new URL(authorizeRes.location);
            assert.strictEqual(upstreamRedirect.origin + upstreamRedirect.pathname, 'https://issuer.example.test/authorize');
            assert.strictEqual(upstreamRedirect.searchParams.get('client_id'), 'upstream-client');
            assert.strictEqual(upstreamRedirect.searchParams.get('redirect_uri'), 'https://mcp.example.test/oauth/test-login/callback');
            assert.strictEqual(store.state.value.client_state, 'client-state');
            assert.strictEqual(store.state.value.endpointId, 'endpoint-1');

            const callbackRes = mockRes();
            await completeAuthorization({
                headers: { host: 'mcp.example.test', 'x-forwarded-proto': 'https', cookie: cookieOf(authorizeRes) },
                query: { code: 'upstream-code', state: store.state.state }
            }, callbackRes, node);

            const clientRedirect = new URL(callbackRes.location);
            assert.strictEqual(clientRedirect.origin + clientRedirect.pathname, 'https://client.example.test/callback');
            assert.strictEqual(clientRedirect.searchParams.get('state'), 'client-state');
            assert.strictEqual(clientRedirect.searchParams.get('code'), store.code.code);
            assert.strictEqual(clientRedirect.searchParams.get('iss'), 'https://mcp.example.test');
            assert.strictEqual(store.state.deleted, true);
            assert.deepStrictEqual(store.code.value.groups, ['team-a']);
            assert.deepStrictEqual(store.code.value.scopes, ['openid', 'profile']);
            const matchingUserInfo = httpMock.get;
            httpMock.get = async url => url === 'https://issuer.example.test/userinfo'
                ? { data: { sub: 'different-subject', groups: ['team-a'] } }
                : matchingUserInfo(url);
            store.code = null;
            store.state.deleted = false;
            await assert.rejects(() => completeAuthorization({
                headers: { host: 'mcp.example.test', 'x-forwarded-proto': 'https', cookie: cookieOf(authorizeRes) },
                query: { code: 'upstream-code', state: store.state.state }
            }, mockRes(), node), /UserInfo subject mismatch/);
            assert.strictEqual(store.code, null);
        } finally {
            httpMock.get = originalGet;
            httpMock.post = originalPost;
        }
    });

    it('rejects OIDC id_token nonce mismatches', async () => {
        const { publicKey, privateKey } = await generateKeyPair('RS256');
        const publicJwk = await exportJWK(publicKey);
        publicJwk.kid = 'test-key';
        publicJwk.alg = 'RS256';
        const idToken = await new SignJWT({ sub: 'subject-1', nonce: 'wrong-nonce' })
            .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
            .setIssuer('https://issuer.example.test/oidc')
            .setAudience('upstream-client')
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey);

        await assert.rejects(
            () => verifyIdToken({
                clientId: 'upstream-client',
                jwks: createLocalJWKSet({ keys: [publicJwk] })
            }, {
                issuer: 'https://issuer.example.test/oidc',
                jwks_uri: 'https://issuer.example.test/jwks'
            }, idToken, 'expected-nonce'),
            /nonce mismatch/
        );
    });

    it('exchanges an authorization code with PKCE S256 into an opaque access token', async () => {
        const verifier = VERIFIER;
        const auth = authNodeWithCode({
            client_id: 'https://client.example.test/metadata.json',
            redirect_uri: 'https://client.example.test/callback',
            code_challenge: sha256Base64Url(verifier),
            resource: 'https://mcp.example.test/mcp/test',
            scopes: ['resource:read'],
            groups: ['team-a'],
            subject: 'subject-1',
            email: 'user@example.test'
        });
        const res = mockRes();

        await exchangeClientCode({
            body: {
                grant_type: 'authorization_code',
                code: 'valid-code',
                client_id: 'https://client.example.test/metadata.json',
                redirect_uri: 'https://client.example.test/callback',
                code_verifier: verifier
            }
        }, res, { authConfig: auth });

        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.body.token_type, 'Bearer');
        assert.strictEqual(res.body.expires_in, 3600);
        assert.strictEqual(res.body.scope, 'resource:read');
        assert.ok(res.body.access_token);
        assert.strictEqual(auth.state.deleted, true);
        assert.strictEqual(auth.state.access.claims.resource, 'https://mcp.example.test/mcp/test');
    });

    // MCP-KEEP-2
    it('rejects an authorization code when PKCE verification fails', async () => {
        const auth = authNodeWithCode({
            client_id: 'https://client.example.test/metadata.json',
            redirect_uri: 'https://client.example.test/callback',
            code_challenge: sha256Base64Url('expected-verifier'),
            resource: 'https://mcp.example.test/mcp/test',
            scopes: ['resource:read']
        });
        const res = mockRes();

        await exchangeClientCode({
            body: {
                grant_type: 'authorization_code',
                code: 'valid-code',
                client_id: 'https://client.example.test/metadata.json',
                redirect_uri: 'https://client.example.test/callback',
                code_verifier: 'wrong-verifier'
            }
        }, res, { authConfig: auth });

        assert.strictEqual(res.statusCode, 400);
        assert.strictEqual(res.body.error, 'invalid_grant');
        assert.strictEqual(auth.state.access, null);
    });
});

describe('provider denial', () => {
    it('returns the provider error to the registered client redirect', async () => {
        let deleted = null;
        const auth = { readState: async state => state === 'server-state' ?
            { redirect_uri: 'http://127.0.0.1:53682/callback', client_state: 'client-state', browserBinding: hashToken('binding'),
                resource: 'https://mcp.example.test/mcp/test' } : null,
            deleteState: async state => { deleted = state; } };
        const redirectTo = async query => {
            const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
                redirect(location) { this.location = location; return this; } };
            const node = { authConfig: auth, publicBaseUrl: 'https://mcp.example.test', serverPath: '/mcp/test' };
            await completeAuthorization({ query, headers: { cookie: bindingCookieName({ headers: {} }, node, query.state) + '=binding' } }, res, node);
            return res;
        };
        const denied = await redirectTo({ error: 'access_denied', state: 'server-state', error_description: 'internal text' });
        const location = new URL(denied.location);
        assert.strictEqual(location.origin + location.pathname, 'http://127.0.0.1:53682/callback');
        assert.strictEqual(location.searchParams.get('error'), 'access_denied');
        assert.strictEqual(location.searchParams.get('state'), 'client-state');
        assert.strictEqual(location.searchParams.get('error_description'), null);
        assert.strictEqual(location.searchParams.get('iss'), 'https://mcp.example.test');
        assert.strictEqual(deleted, 'server-state');
        const unknown = new URL((await redirectTo({ error: 'weird<script>', state: 'server-state' })).location);
        assert.strictEqual(unknown.searchParams.get('error'), 'server_error');
        const forged = await redirectTo({ error: 'access_denied', state: 'missing' });
        assert.strictEqual(forged.statusCode, 400);
        assert.strictEqual(forged.location, undefined);
    });
});

// MCP-DEP-1
describe('identity provider fetch limits', () => {
    it('rejects a 3xx redirect from the identity provider instead of following it', async () => {
        const originalGet = httpMock.get;
        try {
            httpMock.get = async () => ({ status: 302, headers: { location: 'https://attacker.example.test/' } });
            await assert.rejects(
                () => clientMetadata({ allowedClientHosts: 'client.example.test' }, 'https://client.example.test/metadata.json'),
                /Unexpected redirect/
            );
        } finally { httpMock.get = originalGet; }
    });

    // MCP-KEEP-2
    it('rejects a client metadata document that exceeds the 8KiB CIMD limit', async () => {
        const originalGet = httpMock.get;
        try {
            httpMock.get = async () => ({ data: { client_id: 'https://client.example.test/metadata.json', padding: 'x'.repeat(8192) } });
            await assert.rejects(
                () => clientMetadata({ allowedClientHosts: 'client.example.test' }, 'https://client.example.test/metadata.json'),
                /exceeds size limit/
            );
        } finally { httpMock.get = originalGet; }
    });

    it('rejects an oversized declared content-length before reading the body', async () => {
        const originalGet = httpMock.get;
        try {
            httpMock.get = async () => ({ data: { client_id: 'https://client.example.test/metadata.json' },
                headers: { 'content-type': 'application/json', 'content-length': '999999' } });
            await assert.rejects(
                () => clientMetadata({ allowedClientHosts: 'client.example.test' }, 'https://client.example.test/metadata.json'),
                /exceeds size limit/
            );
        } finally { httpMock.get = originalGet; }
    });

    it('rejects an OIDC discovery document that exceeds the 64KiB limit', async () => {
        const originalGet = httpMock.get;
        try {
            httpMock.get = async () => ({ data: {
                issuer: 'https://issuer.example.test/oidc',
                authorization_endpoint: 'https://issuer.example.test/authorize',
                token_endpoint: 'https://issuer.example.test/token',
                userinfo_endpoint: 'https://issuer.example.test/userinfo',
                jwks_uri: 'https://issuer.example.test/jwks',
                padding: 'x'.repeat(65536)
            } });
            await assert.rejects(
                () => oidcDiscovery({ issuerUrl: 'https://issuer.example.test/oidc' }),
                /exceeds size limit/
            );
        } finally { httpMock.get = originalGet; }
    });
});
