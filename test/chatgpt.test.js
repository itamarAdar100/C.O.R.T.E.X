import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentTeam } from '../src/main/agents.js';
import { Brains, matchModel } from '../src/main/brains.js';
import { ChatGPT } from '../src/main/chatgpt.js';
import { loadConfig } from '../src/main/config.js';
import { ModelBridge, toOpenAI, toResponses } from '../src/main/modelBridge.js';
import { SettingsWindow } from '../src/main/settings.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
const events = (...list) => new Response(list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
const done = { type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 2 } } };
const MODELS = { models: [
  { slug: 'gpt-big', display_name: 'GPT-7.2 Big', visibility: 'list', context_window: 300000, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
  { slug: 'gpt-old', display_name: 'GPT-7.1 Big', visibility: 'list' },
  { slug: 'gpt-secret', display_name: 'x', visibility: 'hide' },
] };

// OpenAI, as its documentation describes it. over: what to do differently.
function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-gpt-'));
  const cfg = loadConfig({ userDataDir: dir, appDir: dir, documentsDir: dir });
  const seen = { authorize: [], token: [], asked: [], revoked: [], pages: [] };
  const answers = [];
  let issued = 0;
  const fetchImpl = async (url, o = {}) => {
    if (url.endsWith('/openid-configuration')) return json({ jwks_uri: 'https://auth.openai.com/jwks', revocation_endpoint: 'https://auth.openai.com/revoke' });
    if (url.endsWith('/jwks')) return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
    if (url.endsWith('/revoke')) { seen.revoked.push(Object.fromEntries(o.body)); return new Response(''); }
    if (url.endsWith('/oauth/token')) {
      const f = Object.fromEntries(o.body);
      seen.token.push(f);
      if (over.token) { const r = over.token(f); if (r) return r; }
      const claims = { iss: 'https://auth.openai.com', aud: f.client_id, sub: 'user-1', email: 'sam@example.com', nonce: seen.authorize.at(-1).nonce, exp: Date.now() / 1000 + 60, ...over.claims };
      const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
      issued++;
      return json({ access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 3600, scope: over.scope ?? 'openid resource.invoke chatgpt.tokens.use.direct',
        ...(f.grant_type === 'authorization_code' ? { id_token: `${head}.${sign('sha256', Buffer.from(head), privateKey).toString('base64url')}` } : {}) });
    }
    if (url === 'https://api.openai.com/v1/models') return json(MODELS);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    seen.asked.push({ token: o.headers.Authorization, body: JSON.parse(o.body) });
    return answers.shift();
  };
  // The browser: OpenAI's page sends you back to Cortex.
  const openExternal = async (href) => {
    const url = new URL(href);
    assert.equal(url.origin + url.pathname, 'https://auth.openai.com/api/accounts/authorize');
    const q = Object.fromEntries(url.searchParams);
    seen.authorize.push(q);
    const back = async (fields) => { seen.pages.push((await fetch(`${q.redirect_uri}?${new URLSearchParams(fields)}`)).status); };
    (over.browser || ((b) => b({ code: 'c', state: q.state, client_id: 'oaiapp_1' })))(back, q);
  };
  const lock = { seal: (t) => Buffer.from(Buffer.from(t).toString('base64')), open: (b) => Buffer.from(b.toString(), 'base64').toString() };
  const make = () => new ChatGPT(cfg, { dir, lock, fetchImpl, openExternal, onChange: () => brains?.chatgptChanged() });
  let brains;
  cfg.gpt = make();
  const bridge = new ModelBridge(cfg, { fetchImpl });
  brains = new Brains(cfg, { tools: [], bridge });
  const ask = async (body, effort) => {
    const { env } = await bridge.open(cfg.gpt.models[0], { effort });
    return fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'gpt-big', ...body }) });
  };
  return { dir, cfg, gpt: cfg.gpt, seen, answers, bridge, brains, make, ask };
}

test('signing in: as OpenAI describes it, and kept without showing the tokens', async () => {
  const { gpt, seen, dir, make, cfg } = setup();
  await gpt.signIn();
  const [q] = seen.authorize;
  assert.deepEqual([q.client_id, q.agent_name_hint, q.code_challenge_method, q.resource], ['dynamic_agent_client', 'Cortex', 'S256', 'https://api.openai.com/v1']);
  assert.match(q.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.match(q.ext_agent_host_id, /^urn:uuid:/);
  const [t] = seen.token;
  assert.deepEqual([t.client_id, t.grant_type, t.redirect_uri], ['oaiapp_1', 'authorization_code', q.redirect_uri]);
  assert.equal(createHash('sha256').update(t.code_verifier).digest('base64url'), q.code_challenge);
  assert.deepEqual(gpt.models.map((m) => m.id), ['chatgpt-gpt-big', 'chatgpt-gpt-old']);
  assert.deepEqual(gpt.state(), { signedIn: true, ended: false, waiting: false, email: 'sam@example.com' });
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'chatgpt.bin'), 'utf8'), /access-1/);
  assert.ok(cfg.guard.isSecret(path.join(dir, 'chatgpt.bin')));

  // After a restart it is still there. Signing in again goes on with the id OpenAI gave this Cortex.
  const later = make();
  assert.equal(await later.token(), 'access-1');
  await later.signOut();
  assert.deepEqual(seen.revoked, [{ token: 'refresh-1', token_type_hint: 'refresh_token', client_id: 'oaiapp_1' }]);
  assert.deepEqual([later.signedIn, later.models], [false, []]);
  await later.signIn();
  assert.deepEqual([seen.authorize[1].client_id, seen.authorize[1].agent_name_hint, seen.authorize[1].ext_agent_host_id], ['oaiapp_1', undefined, q.ext_agent_host_id]);
});

test('a sign-in that is refused, forged, incomplete or cancelled changes nothing', async () => {
  for (const [over, why] of [
    [{ browser: (back, q) => back({ error: 'access_denied', state: q.state }) }, /did not allow/],
    [{ claims: { aud: 'someone-else' } }, /could not be verified/],
    [{ claims: { nonce: 'old' } }, /could not be verified/],
    [{ scope: 'openid email' }, /not allowed to use your ChatGPT plan/],
    [{ browser: (back, q) => back({ code: 'c', state: q.state }) }, /did not finish/],
  ]) {
    const { gpt } = setup(over);
    await assert.rejects(gpt.signIn(), why);
    assert.deepEqual([gpt.signedIn, gpt.pending], [false, null]);
  }
  // An answer that isn't for this sign-in is ignored; Cortex goes on waiting.
  const t = setup({ browser: (back) => back({ code: 'evil', state: 'guess' }) });
  const waiting = t.gpt.signIn();
  while (!t.seen.pages.length) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([t.seen.pages, t.seen.token], [[404], []]);
  t.gpt.cancel();
  await assert.rejects(waiting, /cancelled/);
});

test('tokens are renewed once for everyone, and an ended sign-in says so', async () => {
  let ended = false;
  const { gpt, seen, cfg } = setup({ token: (f) => (ended && f.grant_type === 'refresh_token' ? json({ error: 'refresh_token_expired' }, 400) : null) });
  await gpt.signIn();
  cfg.subscription = 'chatgpt';
  assert.deepEqual(await Promise.all([gpt.token('access-1'), gpt.token('access-1')]), ['access-2', 'access-2']);
  assert.deepEqual(seen.token.slice(1).map((f) => [f.refresh_token, f.client_id]), [['refresh-1', 'oaiapp_1']]);
  ended = true;
  await assert.rejects(gpt.token('access-2'), /Sign in again/);
  assert.equal(gpt.state().ended, true);
  assert.ok(gpt.worker); // not quietly Claude
});

test('a request to the plan: what it has to hold, tools and back', async () => {
  const { gpt, ask, seen, answers } = setup();
  await gpt.signIn();
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'xyz' };
  answers.push(json({ detail: 'expired' }, 401), events({ type: 'response.created' }, { type: 'response.output_text.delta', delta: 'On it.' },
    { type: 'response.output_item.done', item: reasoning },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"a":1}' } }, done), events({ type: 'response.output_text.delta', delta: 'Done' }, done));
  const tools = [{ name: 'Read', description: 'd', input_schema: { type: 'object' } }];
  const first = await (await ask({ system: 'Be brief.', temperature: 1, max_tokens: 9, tools, messages: [{ role: 'user', content: 'hi' }] }, 'low')).json();
  assert.deepEqual(seen.asked.map((a) => a.token), ['Bearer access-1', 'Bearer access-2']);
  assert.deepEqual(seen.asked[1].body, {
    model: 'gpt-big', instructions: 'Be brief.', input: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', name: 'Read', description: 'd', parameters: { type: 'object' }, strict: false }],
    store: false, stream: true, include: ['reasoning.encrypted_content'], reasoning: { effort: 'low' },
  });
  assert.equal(first.stop_reason, 'tool_use');
  assert.deepEqual(first.usage, { input_tokens: 9, output_tokens: 2 });
  await ask({ messages: [
    { role: 'user', content: 'hi' }, { role: 'assistant', content: first.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: first.content[1].id, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] },
  ] }, 'low');
  assert.deepEqual(seen.asked[2].body.input.slice(1), [
    { role: 'assistant', content: 'On it.' }, reasoning,
    { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"a":1}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'The picture follows.' },
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
  ]);
  assert.deepEqual(toResponses({ ...toOpenAI({ messages: [], tools, tool_choice: { type: 'tool', name: 'Read' } }) }).tool_choice, { type: 'function', name: 'Read' });
});

test('the plan’s limit is explained, also when it comes late, and not tried again and again', async () => {
  const { gpt, ask, bridge, answers } = setup();
  await gpt.signIn();
  const error = { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' };
  const messages = [{ role: 'user', content: 'x' }];
  answers.push(json({ error }, 429), events({ type: 'response.created' }, { type: 'response.failed', response: { error } }), json({ error }, 429), events({ type: 'response.output_text.delta', delta: 'Hal' }));
  for (let i = 0; i < 2; i++) {
    const res = await ask({ messages });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /usage limit of your ChatGPT plan/);
  }
  await assert.rejects(bridge.askJson(gpt.models[0], { prompt: 'p', schema: {} }), /usage limit/);
  assert.equal((await ask({ messages })).status, 502); // cut off
});

test('Cortex without Claude: the brain, the agents and the memory all run on ChatGPT', async () => {
  const { cfg, brains, seen, answers, bridge } = setup();
  const s = new SettingsWindow({ electron: { ipcMain: { handle() {} } }, cfg, brains, pilot: { restart() {} }, onChange() {}, setBrain: (id) => { brains.active = brains.models.find((m) => m.id === id); } });
  await assert.rejects(async () => s.ops.runOn('chatgpt'), /Sign in/);
  await s.ops.chatgptSignIn();
  assert.deepEqual([cfg.subscription, brains.active.id, brains.handsOn], ['chatgpt', 'chatgpt-gpt-big', true]);
  const team = new AgentTeam(cfg, { bridge, models: () => brains.forAgents });
  assert.equal(team.sessionOptions('coder').other.id, 'chatgpt-gpt-big');
  answers.push(events({ type: 'response.output_text.delta', delta: '{"memories":[]}' }, done));
  assert.deepEqual(await brains.extract({ local: null, system: 's', prompt: 'p', schema: { type: 'object' } }), { memories: [] });
  assert.deepEqual(seen.asked[0].body.text.format, { type: 'json_schema', strict: false, name: 'answer', schema: { type: 'object' } });
  for (const [say, id] of [['chatgpt', 'big'], ["צ'אט ג'יפיטי", 'big'], ['gpt 7.1 big', 'old'], ['GPT-7.2 Big', 'big']]) assert.equal(matchModel(say, brains.models)?.id, `chatgpt-gpt-${id}`, say);

  await s.ops.chatgptSignOut();
  assert.deepEqual([cfg.subscription, brains.active.id, brains.all.some((m) => m.type === 'chatgpt')], ['claude', 'claude', false]);
  assert.equal(team.sessionOptions('coder').model, cfg.claude.model);
});
