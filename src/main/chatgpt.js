// "Continue with ChatGPT": Cortex on a ChatGPT plan instead of a Claude subscription.
//
// This is OpenAI's own way for open-source programs on your PC to use your plan ("Sign in with ChatGPT", token sharing):
// https://developers.openai.com/siwc/token-sharing-open-source
// You sign in and agree in your browser, on OpenAI's page. Cortex never sees your password. It gets a token that it may
// only use for asking models; modelBridge.js sends it to OpenAI and nowhere else. It is kept encrypted in chatgpt.bin.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { saveFile } from './files.js';

const AUTH = 'https://auth.openai.com';
const API = 'https://api.openai.com/v1';
const PLAN = 'chatgpt.tokens.use.direct'; // the permission to use the plan
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN}`;
const CALLBACK = '/auth/callback'; // OpenAI allows another port later, but not another path
const SIGN_IN_TIME = 10 * 60 * 1000;
const EARLY = 2 * 60 * 1000; // get a new token this long before the old one ends
const MODELS_AGE = 60 * 60 * 1000;
const SIGN_IN_AGAIN = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
// What the first model in OpenAI's list is also called, so that "switch to ChatGPT" works.
const ALIASES = ['chatgpt', 'chat gpt', 'gpt', "צ'אט ג'יפיטי", "צ'אטג'יפיטי", "ג'יפיטי", "צ'אט gpt"];

const random = () => randomBytes(32).toString('base64url');
const failure = (status, message) => Object.assign(new Error(message), { status });
const AGAIN = 'Your ChatGPT sign-in has ended. Sign in again in Settings > Models.';

const page = (title, text) => `<!doctype html><meta charset="utf-8"><title>Cortex</title>
<body style="font:18px system-ui;background:#080d17;color:#dce8ff;display:grid;place-content:center;height:100vh;margin:0;text-align:center">
<h1 style="font-weight:600">${title}</h1><p>${text}</p>`;

export class ChatGPT {
  // lock: { seal(text) -> Buffer, open(Buffer) -> text }, as in approvals.js. onChange(): signed in or out, or other models.
  constructor(cfg, { dir, lock, openExternal, onChange, fetchImpl }) {
    this.cfg = cfg;
    this.file = path.join(dir, 'chatgpt.bin');
    this.lock = lock;
    this.openExternal = openExternal;
    this.onChange = onChange;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.pending = null; // the sign-in going on in the browser: an AbortController
    this.refreshing = null;
    this.listed = 0; // when the models were last asked for
    this.data = {};
    try {
      this.data = JSON.parse(lock.open(fs.readFileSync(this.file)));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[chatgpt] the sign-in could not be read:', err.message);
    }
    // Names this PC's Cortex to OpenAI, without saying anything about you.
    this.data.host ||= `urn:uuid:${randomUUID()}`;
  }

  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    saveFile(this.file, this.lock.seal(JSON.stringify(this.data)), { mode: 0o600 });
  }

  get signedIn() {
    return !!this.data.tokens;
  }

  // For the model list, in OpenAI's order.
  get models() {
    if (!this.signedIn) return [];
    return (this.data.models || []).map((m, i) => ({
      id: `chatgpt-${m.slug}`, label: m.name, type: 'chatgpt', model: m.slug, context: m.context, efforts: m.efforts, aliases: i ? [] : ALIASES,
    }));
  }

  // The model for everything Cortex does besides talking (agents, memory, the screen), if you chose ChatGPT for that.
  // null: Claude does it.
  get worker() {
    if (this.cfg.subscription !== 'chatgpt') return null;
    const hidden = new Set(this.cfg.hiddenModels);
    return this.models.find((m) => !hidden.has(m.id)) || this.models[0] || null;
  }

  state() {
    return { signedIn: this.signedIn, ended: !!this.data.tokens?.ended, waiting: !!this.pending, email: this.data.email || '' };
  }

  // ---------- Signing in ----------

  async signIn() {
    if (this.pending) throw new Error('The sign-in page is already open in your browser.');
    const stop = new AbortController();
    this.pending = stop;
    this.onChange?.();
    const timer = setTimeout(() => stop.abort(new Error('The sign-in took too long. Try again.')), SIGN_IN_TIME);
    const server = http.createServer();
    try {
      await new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const known = this.data.clientId;
      const [state, nonce, verifier] = [random(), random(), random()];
      const redirect = `http://127.0.0.1:${server.address().port}${CALLBACK}`;
      const answer = this.#callback(server, state, stop.signal);
      answer.catch(() => {}); // the browser may fail to open first
      const url = new URL(`${AUTH}/api/accounts/authorize`);
      url.search = new URLSearchParams({
        client_id: known || 'dynamic_agent_client', // the first time, OpenAI gives this Cortex an id of its own
        ...(known ? {} : { agent_name_hint: 'Cortex' }),
        ...(known && this.data.tokens?.id ? { id_token_hint: this.data.tokens.id } : {}),
        ext_agent_host_id: this.data.host,
        response_type: 'code', redirect_uri: redirect, scope: SCOPE, resource: API, state, nonce,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      await this.openExternal(url.href);
      const { code, clientId } = await answer;
      if (known && clientId && clientId !== known) throw new Error('OpenAI answered for another program. Try again.');
      const client = clientId || known;
      if (!client) throw new Error('OpenAI did not finish the sign-in. Try again.');
      const t = await this.#token({ grant_type: 'authorization_code', client_id: client, code, code_verifier: verifier, redirect_uri: redirect }, stop.signal);
      const who = await this.#identity(t.id_token, client, nonce, stop.signal);
      if (!String(t.scope || '').split(/\s+/).includes(PLAN)) throw new Error('Cortex was not allowed to use your ChatGPT plan. Sign in again and allow it.');
      stop.signal.throwIfAborted();
      const models = await this.#listModels(t.access_token, stop.signal);
      if (!models.length) throw new Error('This ChatGPT account has no models that Cortex can use.');
      this.data = { host: this.data.host, clientId: client, account: who.sub, email: String(who.email || ''), models, tokens: this.#kept(t) };
      this.listed = Date.now();
      this.#save();
    } catch (err) {
      // OpenAI no longer knows this Cortex: start over with a new id next time.
      if (err.code === 'invalid_client') { delete this.data.clientId; this.#save(); }
      throw stop.signal.aborted ? stop.signal.reason : err;
    } finally {
      clearTimeout(timer);
      server.close();
      this.pending = null;
      this.onChange?.();
    }
  }

  cancel() {
    this.pending?.abort(new Error('The sign-in was cancelled.'));
  }

  // Waits for the browser to come back from OpenAI's page.
  #callback(server, state, signal) {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      server.on('request', (req, res) => {
        const url = URL.parse(req.url, 'http://127.0.0.1');
        const q = url?.searchParams;
        const say = (status, ...text) => {
          res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end(page(...text));
        };
        // Anything else that calls this address is not the answer.
        if (url?.pathname !== CALLBACK || q.get('state') !== state) return say(404, 'Nothing here', 'Go back to Cortex.');
        if (q.get('error') || !q.get('code')) {
          say(200, 'Not signed in', 'You can close this tab and go back to Cortex.');
          return reject(new Error(q.get('error') === 'access_denied' ? 'You did not allow it, so nothing was changed.' : `OpenAI could not sign you in (${q.get('error') || 'no answer'}).`));
        }
        say(200, 'Signed in', 'You can close this tab and go back to Cortex.');
        return resolve({ code: q.get('code'), clientId: q.get('client_id') });
      });
    });
  }

  async #request(url, options, signal) {
    try {
      return await this.fetch(url, { ...options, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]) });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw failure(503, 'OpenAI could not be reached.');
    }
  }

  async #token(fields, signal) {
    const res = await this.#request(`${AUTH}/api/accounts/oauth/token`, { method: 'POST', body: new URLSearchParams({ ...fields, resource: API }) }, signal);
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.access_token) return json;
    const code = typeof json.error === 'string' ? json.error : json.error?.code;
    throw Object.assign(failure(res.status, `OpenAI did not accept the sign-in (${code || `error ${res.status}`}).`), { code });
  }

  #kept(t, old = {}) {
    return { access: t.access_token, refresh: t.refresh_token || old.refresh, id: t.id_token || old.id, until: Date.now() + (t.expires_in || 3600) * 1000 };
  }

  async #discovery(signal) {
    const res = await this.#request(`${AUTH}/.well-known/openid-configuration`, {}, signal);
    if (!res.ok) throw failure(res.status, `OpenAI answered with error ${res.status}.`);
    return res.json();
  }

  // Who signed in. The ID token has to be from OpenAI, for this Cortex and for this very sign-in.
  async #identity(token, client, nonce, signal) {
    const bad = () => new Error('OpenAI’s answer could not be verified. Try again.');
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw bad();
    const res = await this.#request((await this.#discovery(signal)).jwks_uri, {}, signal);
    const { keys } = await res.json();
    let claims;
    try {
      const read = (p) => JSON.parse(Buffer.from(p, 'base64url'));
      const { alg, kid } = read(parts[0]);
      const jwk = keys.find((k) => k.kid === kid);
      if (!['RS256', 'ES256'].includes(alg) || !verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`),
        { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'))) throw bad();
      claims = read(parts[1]);
    } catch {
      throw bad();
    }
    if (claims.iss !== AUTH || ![claims.aud].flat().includes(client) || claims.nonce !== nonce || !(claims.exp * 1000 > Date.now()) || !claims.sub) throw bad();
    return claims;
  }

  async signOut() {
    const { tokens, clientId, host } = this.data;
    this.data = { host, clientId }; // the id of this Cortex stays, for the next sign-in
    this.#save();
    this.onChange?.();
    if (!tokens) return;
    try {
      const { revocation_endpoint: url } = await this.#discovery();
      await this.#request(url, { method: 'POST', body: new URLSearchParams({ token: tokens.refresh, token_type_hint: 'refresh_token', client_id: clientId }) });
    } catch (err) {
      console.warn('[chatgpt] OpenAI was not told about the sign-out:', err.message); // it ends by itself after 30 days
    }
  }

  // ---------- Using it ----------

  // A token that works now. not: one that OpenAI just refused.
  async token(not) {
    const t = this.data.tokens;
    if (!t || t.ended) throw failure(401, AGAIN);
    if (t.access !== not && Date.now() < t.until - EARLY) return t.access;
    // One at a time: each refresh makes the one before it useless.
    this.refreshing ||= this.#refresh(t).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async #refresh(t) {
    try {
      const fresh = this.#kept(await this.#token({ grant_type: 'refresh_token', client_id: this.data.clientId, refresh_token: t.refresh }), t);
      if (this.data.tokens !== t) throw failure(401, AGAIN); // signed out meanwhile
      this.data.tokens = fresh;
      this.#save();
      return fresh.access;
    } catch (err) {
      if (!SIGN_IN_AGAIN.has(err.code) || this.data.tokens !== t) throw err;
      t.ended = true; // the models stay in the list, so that Cortex doesn't quietly go on with Claude
      this.#save();
      this.onChange?.();
      throw failure(401, AGAIN);
    }
  }

  async #listModels(token, signal) {
    const res = await this.#request(`${API}/models`, { headers: { Authorization: `Bearer ${token}` } }, signal);
    if (!res.ok) throw failure(res.status, `OpenAI could not list your models (error ${res.status}).`);
    return ((await res.json()).models || []).filter((m) => m.visibility === 'list' && m.slug).map((m) => ({
      slug: m.slug, name: m.display_name || m.slug,
      ...(m.context_window > 0 ? { context: m.context_window } : {}),
      // How hard it can think, if the list says so.
      efforts: (m.supported_reasoning_levels || []).map((l) => l?.effort).filter(Boolean),
    }));
  }

  // The account's models change now and then.
  async refreshModels() {
    if (!this.signedIn || this.data.tokens.ended || Date.now() - this.listed < MODELS_AGE) return;
    this.listed = Date.now();
    const { account } = this.data;
    try {
      const models = await this.#listModels(await this.token());
      if (!models.length || this.data.account !== account || JSON.stringify(models) === JSON.stringify(this.data.models)) return;
      this.data.models = models;
      this.#save();
      this.onChange?.();
    } catch (err) {
      console.warn('[chatgpt] models not refreshed:', err.message);
    }
  }
}
