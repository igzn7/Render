'use strict';
// Teste automático do servidor: simula jogadores reais (criar sala, senha, times, começar, posição, sair).
//   node test.js                    -> sobe um servidor local temporário e testa
//   node test.js ws://IP:9080       -> testa um servidor que já está rodando (Termux, Render...)
// Precisa do Node 22+ (WebSocket nativo) ou de um Node com a flag --experimental-websocket.

const url = process.argv[2];
let local = null;
let target = url;

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function assert(cond, msg) {
  if (!cond) { console.error('FALHOU:', msg); process.exit(1); }
  console.log('ok  -', msg);
}

function client(name, skin) {
  const ws = new WebSocket(target);
  const c = { ws, name, msgs: [], cid: -1, slot: -1, open: false };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); c.msgs.push(m); };
  c.opened = new Promise((res, rej) => { ws.onopen = () => { c.open = true; res(); }; ws.onerror = rej; });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.next = async (t, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const i = c.msgs.findIndex((m) => m.t === t);
      if (i >= 0) return c.msgs.splice(i, 1)[0];
      await wait(10);
    }
    throw new Error(name + ': não chegou "' + t + '"');
  };
  c.hello = async () => {
    await c.opened;
    c.send({ t: 'hello', v: 1, id: 'id-' + name, name, level: 3, skin: skin || { pattern: 'listras' } });
    const w = await c.next('welcome');
    c.cid = w.cid;
    return w;
  };
  return c;
}

(async () => {
  if (!url) {
    process.env.PORT = '0';
    const srv = require('./server.js');
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    local = srv;
    target = 'ws://127.0.0.1:' + srv.server.address().port;
    console.log('servidor de teste em', target);
  }

  // 1) conexão + hello/welcome + ping/pong + lista vazia
  const a = client('Ana');
  const w = await a.hello();
  assert(w.cid > 0 && typeof w.region === 'string', 'welcome com cid e região');
  a.send({ t: 'ping', n: 7 });
  assert((await a.next('pong')).n === 7, 'ping -> pong com o mesmo número');
  a.send({ t: 'list' });
  assert((await a.next('rooms')).rooms.length === 0, 'lista de salas começa vazia');

  // 2) criar sala: validações e criação (a Ana vira o REF e entra no time vermelho)
  a.send({ t: 'create_room', title: 'ab', field: '1x1', duration: 300 });
  assert((await a.next('error')).code === 'titulo_invalido', 'título curto é recusado');
  a.send({ t: 'create_room', title: '1v1 do teste', field: '1x1', duration: 300 });
  const cd = await a.next('room');   // criou de verdade...
  a.send({ t: 'leave_room' });
  await a.next('left');
  a.send({ t: 'create_room', title: '1v1 do teste', field: '1x1', duration: 300 });
  assert((await a.next('error')).code === 'espere', 'criar sala em seguida exige esperar alguns segundos');
  await wait(3100);
  a.send({ t: 'create_room', title: '1v1 do teste', field: '9x9', duration: 300 });
  assert((await a.next('error')).code === 'campo_invalido', 'campo inválido é recusado');
  await wait(3100);
  a.send({ t: 'create_room', title: '1v1 do teste', field: '1x1', duration: 300, golden: true, locked: true, password: 'abc123' });
  const ra = await a.next('room');
  assert(ra.room.title === '1v1 do teste' && ra.room.locked && ra.room.golden && ra.room.owner === a.cid, 'sala criada: título, senha, gol de ouro e REF');
  assert(ra.room.members.length === 1 && ra.room.members[0].team === 'red', 'Ana entra no time vermelho');
  const rid = ra.room.id;

  // 3) o Beto vê a sala na lista, erra a senha, depois entra (time azul)
  const b = client('Beto', { pattern: 'xadrez', c1: '#ff0000', hack: 'x'.repeat(100) });
  await b.hello();
  b.send({ t: 'list' });
  const lst = await b.next('rooms');
  assert(lst.rooms.length === 1 && lst.rooms[0].id === rid && lst.rooms[0].locked && lst.rooms[0].players === 1, 'lista mostra a sala (com cadeado, 1 jogador)');
  b.send({ t: 'join_room', id: rid, password: 'errada' });
  assert((await b.next('error')).code === 'senha', 'senha errada é recusada');
  b.send({ t: 'join_room', id: 'nao-existe', password: '' });
  assert((await b.next('error')).code === 'sala_inexistente', 'sala inexistente é recusada');
  b.send({ t: 'join_room', id: rid.toUpperCase(), password: 'abc123' });
  const rb = await b.next('room');
  assert(rb.room.members.length === 2 && rb.you === b.cid, 'Beto entra com a senha certa (aceita o código em maiúsculas)');
  assert(rb.room.members[1].team === 'blue' && rb.room.members[1].skin.pattern === 'xadrez' && rb.room.members[1].skin.hack === undefined, 'Beto vai para o time azul e a skin é filtrada');
  const ra2 = await a.next('room');
  assert(ra2.room.members.length === 2, 'Ana recebe a sala atualizada com 2 jogadores');

  // 4) só o REF mexe na sala
  b.send({ t: 'room_config', duration: 120 });
  assert((await b.next('error')).code === 'so_dono', 'quem não é REF não muda a configuração');
  b.send({ t: 'start_match' });
  assert((await b.next('error')).code === 'so_dono', 'quem não é REF não começa a partida');
  a.send({ t: 'room_config', field: '1x1', duration: 120, golden: false });
  const rc = await a.next('room');
  assert(rc.room.duration === 120 && rc.room.golden === false, 'REF muda duração e modo');
  await b.next('room');

  // 5) REF move jogador: time cheio é recusado, espectador funciona, e sem os dois times não começa
  a.send({ t: 'move_player', cid: b.cid, team: 'red' });
  assert((await a.next('error')).code === 'time_cheio', 'time cheio é recusado (1x1)');
  a.send({ t: 'move_player', cid: b.cid, team: 'spec' });
  const rs = await a.next('room');
  assert(rs.room.members.find((m) => m.cid === b.cid).team === 'spec', 'REF manda o Beto para espectadores');
  await b.next('room');
  a.send({ t: 'start_match' });
  assert((await a.next('error')).code === 'times_incompletos', 'sem jogador nos dois times não começa');
  a.send({ t: 'move_player', cid: b.cid, team: 'blue' });
  await a.next('room'); await b.next('room');

  // 6) começar a partida: todos recebem match_start; depois a posição sincroniza
  b.send({ t: 'pos', x: 1, z: 1, vx: 0, vz: 0 });   // antes de começar: ignorado
  a.send({ t: 'start_match' });
  const sa = await a.next('match_start');
  const sb = await b.next('match_start');
  assert(sa.room.members.length === 2 && sb.room.id === rid, 'os dois recebem match_start com a sala');
  a.send({ t: 'pos', x: -5.5, z: 1.25, vx: 2, vz: 0 });
  b.send({ t: 'pos', x: 6, z: -2, vx: 0, vz: 1 });
  const nb = await b.next('snap');
  assert(nb.s.length === 1 && nb.s[0][0] === a.cid && nb.s[0][1] === -5.5 && nb.s[0][2] === 1.25, 'Beto recebe a posição da Ana (e só a dela)');
  const na = await a.next('snap');
  assert(na.s.length === 1 && na.s[0][0] === b.cid && na.s[0][1] === 6, 'Ana recebe a posição do Beto (o "pos" de antes da partida foi ignorado)');

  // 7) segunda sala não mistura
  const c = client('Caio');
  await c.hello();
  c.send({ t: 'create_room', title: 'Outra sala', field: '2x2', duration: 600 });
  const rcaio = await c.next('room');
  c.send({ t: 'pos', x: 1, z: 1, vx: 0, vz: 0 });
  await wait(150);
  assert(!a.msgs.some((m) => m.t === 'snap' && m.s.some((p) => p[0] === c.cid)), 'posição do Caio não vaza para a outra sala');
  assert(rcaio.room.per_team === 2 && rcaio.room.cap === 8, 'campo 2x2: 2 por time, 8 vagas');

  // 8) o REF sai: o Beto vira REF e é avisado; depois o Beto desconecta e a sala some
  a.send({ t: 'leave_room' });
  assert((await a.next('left')).reason === 'saiu', 'Ana sai da sala');
  const rn = await b.next('room');
  assert(rn.room.owner === b.cid && rn.room.members.length === 1, 'Beto vira o REF e vê só ele na sala');
  b.ws.close();
  await wait(200);
  a.send({ t: 'list' });
  const l2 = await a.next('rooms');
  assert(l2.rooms.length === 1 && l2.rooms[0].title === 'Outra sala', 'sala vazia some da lista (sobra só a do Caio)');

  // 9) desconexão do Caio: a sala dele some também
  c.ws.close();
  await wait(200);
  a.send({ t: 'list' });
  assert((await a.next('rooms')).rooms.length === 0, 'quando o último jogador cai, a sala some');

  // 10) versão errada é recusada
  const d = client('Velho');
  await d.opened;
  d.send({ t: 'hello', v: 999, name: 'Velho' });
  assert((await d.next('error')).code === 'versao', 'versão de protocolo errada é recusada');

  console.log('\nTUDO CERTO: servidor funcionando.');
  a.ws.close();
  if (local) setTimeout(() => process.exit(0), 100); else process.exit(0);
})().catch((e) => { console.error('ERRO NO TESTE:', e.message || e); process.exit(1); });
