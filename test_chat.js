'use strict';
// Teste do chat com selo/clube/canal CLUBE, usando um Supabase de mentira.
const http = require('http'); const os = require('os'); const path = require('path');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(c, m) { if (!c) { console.error('FALHOU:', m); process.exit(1); } console.log('ok  -', m); }
const USERS = {
  tokA: { id: '11111111-1111-1111-1111-111111111111', nick: 'Igzn7', code: 'aaaaaa', verified: 'dono', club: { name: 'IGZ', tag: 'IGZ', region: 'br' } },
  tokB: { id: '22222222-2222-2222-2222-222222222222', nick: 'Drext7', code: 'bbbbbb', verified: '', club: { name: 'igz', tag: 'IGZ', region: 'br' } },
  tokC: { id: '33333333-3333-3333-3333-333333333333', nick: 'Solo', code: 'cccccc', verified: 'verificado', club: null },
};
const mock = http.createServer((req, res) => {
  const tok = (req.headers.authorization || '').replace('Bearer ', ''); const u = USERS[tok];
  const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!u) return send(401, {});
  if (req.url.startsWith('/auth/v1/user')) return send(200, { id: u.id });
  if (req.url.startsWith('/rest/v1/profiles')) return send(200, [{ nickname: u.nick, player_id: u.code, level: 3, skin: {} }]);
  if (req.url.startsWith('/rest/v1/rpc/rft_me_json')) return send(200, { verified: u.verified, club: u.club });
  send(404, {});
});
mock.listen(0, async () => {
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + mock.address().port; process.env.SUPABASE_KEY = 'pub';
  process.env.PORT = '0'; process.env.DATA_FILE = path.join(os.tmpdir(), 'rft_chat_' + Date.now() + '.json');
  const srv = require('./server.js'); await srv.start();
  const port = srv.server.address().port;
  function client(token, region) {
    const ws = new WebSocket('ws://127.0.0.1:' + port); const c = { msgs: [] };
    ws.onmessage = (e) => c.msgs.push(JSON.parse(e.data));
    c.open = new Promise((r) => (ws.onopen = r)); c.send = (o) => ws.send(JSON.stringify(o));
    c.all = (t) => c.msgs.filter((m) => m.t === t);
    c.start = async () => { await c.open; c.send({ t: 'hello', v: 1, id: 'x', name: 'x', token, region }); await wait(400); c.send({ t: 'chat_join' }); await wait(200); };
    c.close = () => ws.close(); return c;
  }
  const a = client('tokA', 'br'), b = client('tokB', 'us'), s = client('tokC', 'zz');
  await a.start(); await b.start(); await s.start();
  a.send({ t: 'chat', ch: 'br', text: 'eae cloud!' }); await wait(300);
  let m = b.all('chat')[0];
  assert(m && m.name === 'Igzn7' && m.verified === 'dono' && m.region === 'br' && m.tag === 'IGZ', 'mensagem do BRASIL leva nome, selo, bandeira e tag');
  b.send({ t: 'chat', ch: 'global', text: 'hello' }); await wait(300);
  m = a.all('chat').find((x) => x.ch === 'global');
  assert(m && m.verified === '' && m.region === 'us', 'GLOBAL: sem selo, bandeira us do cliente');
  await wait(1600); a.send({ t: 'chat', ch: 'club', text: 'só do clube' }); await wait(300);
  assert(b.all('chat').some((x) => x.ch === 'club' && x.text === 'só do clube'), 'CLUBE chega para quem é do mesmo clube (nome sem diferenciar maiúscula)');
  assert(!s.all('chat').some((x) => x.ch === 'club'), 'CLUBE não chega para quem está fora do clube');
  s.send({ t: 'chat', ch: 'club', text: 'invasor' }); await wait(300);
  assert(!a.all('chat').some((x) => x.text === 'invasor'), 'quem não tem clube não consegue falar no CLUBE');
  s.send({ t: 'chat', ch: 'br', text: 'oi' }); await wait(300);
  m = a.all('chat').find((x) => x.text === 'oi');
  assert(m && m.verified === 'verificado' && m.region === 'br' && m.tag === '', 'região inválida vira br; sem clube = sem tag');
  const late = client('tokB', 'br'); await late.start();
  assert(late.all('chat').some((x) => x.ch === 'club'), 'quem entra depois recebe o histórico do CLUBE');
  const anon = client('', 'br'); await anon.start(); anon.send({ t: 'chat', ch: 'br', text: 'anon' }); await wait(300);
  m = a.all('chat').find((x) => x.text === 'anon');
  assert(m && m.verified === '' && m.tag === '', 'sem token: sem selo e sem clube (não dá para forjar)');
  console.log('TUDO OK'); process.exit(0);
});
