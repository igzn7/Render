// Testes de integração do servidor RFT 27: chat, espectadores, bots e sincronização.
// Rodar: node test.js
'use strict';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
function ok(value, label) { if (!value) throw new Error('FALHOU: ' + label); pass++; console.log('ok - ' + label); }
function client(name) {
  const ws = new WebSocket(target);
  const c = { ws, inbox: [] };
  ws.onmessage = (e) => { try { c.inbox.push(JSON.parse(e.data)); } catch (_) {} };
  c.open = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  c.send = (m) => ws.send(JSON.stringify(m));
  c.next = async (type, predicate = () => true, ms = 3500) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const i = c.inbox.findIndex((m) => m.t === type && predicate(m));
      if (i >= 0) return c.inbox.splice(i, 1)[0];
      await wait(10);
    }
    throw new Error(name + ': não recebeu ' + type);
  };
  c.hello = async () => { await c.open; c.send({ t: 'hello', v: 1, name, id: name, level: 1, skin: {} }); return c.next('welcome'); };
  return c;
}
let target;
(async () => {
  process.env.PORT = '0';
  const srv = require('./server.js');
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  target = 'ws://127.0.0.1:' + srv.server.address().port;
  const host = client('REF'), guest = client('Visitante');
  await Promise.all([host.hello(), guest.hello()]);

  // Chat usa a mesma versão de protocolo e conexão WebSocket do servidor.
  host.send({ t: 'chat_join' }); guest.send({ t: 'chat_join' });
  await host.next('chat_ready'); await guest.next('chat_ready');
  host.send({ t: 'chat', ch: 'br', text: 'teste brasil' });
  const ownChat = await host.next('chat', (m) => m.text === 'teste brasil');
  const guestChat = await guest.next('chat', (m) => m.text === 'teste brasil');
  ok(ownChat.ch === 'br' && guestChat.name === 'REF', 'chat Brasil envia e distribui para outros jogadores');
  await wait(1550);
  guest.send({ t: 'chat', ch: 'global', text: 'teste global' });
  const globalChat = await host.next('chat', (m) => m.text === 'teste global');
  ok(globalChat.ch === 'global' && globalChat.name === 'Visitante', 'chat Global funciona');

  // Criador e convidado entram como espectadores; nenhum autoTeam.
  host.send({ t: 'create_room', title: 'Teste dos bots', field: '1x1', duration: 180 });
  const created = await host.next('room');
  const roomId = created.room.id;
  ok(created.room.members[0].team === 'spec', 'criador entra como espectador');
  host.send({ t: 'add_bot' });
  const withBot = await host.next('room', (m) => m.room.members.some((p) => p.is_bot));
  const bot = withBot.room.members.find((p) => p.is_bot);
  ok(bot && bot.name === 'Bot 1' && bot.team === 'blue' && bot.cid >= 1000000, 'REF adiciona Bot 1 no time azul');
  host.send({ t: 'move_player', cid: created.you, team: 'red' });
  const movedHost = await host.next('room', (m) => m.room.members.find((p) => p.cid === created.you)?.team === 'red');
  ok(movedHost.room.members.find((p) => p.cid === created.you).team === 'red', 'REF consegue se colocar no time vermelho');
  guest.send({ t: 'join_room', id: roomId });
  const joined = await guest.next('room');
  await host.next('room', (m) => m.room.members.some((p) => p.cid === joined.you));
  ok(joined.room.members.find((p) => p.cid === joined.you).team === 'spec', 'jogador que entra também fica espectador');

  // Remoção do bot e nova adição, para verificar os dois comandos.
  host.send({ t: 'remove_bot', cid: bot.cid });
  await host.next('room', (m) => !m.room.members.some((p) => p.cid === bot.cid));
  host.send({ t: 'add_bot' });
  const readded = await host.next('room', (m) => m.room.members.some((p) => p.is_bot));
  const bot2 = readded.room.members.find((p) => p.is_bot);
  ok(bot2 && bot2.team === 'blue', 'bot pode ser adicionado novamente após remoção');

  host.inbox.length = 0; guest.inbox = guest.inbox.filter((m) => m.t !== 'room');
  host.send({ t: 'start_match' });
  await host.next('match_start'); await guest.next('match_start');
  host.send({ t: 'pos', x: -4, z: 0, vx: 0, vz: 0, b: [-3, 0.2, 0, 0, 0, 0] });
  const snap = await guest.next('snap', (m) => m.s.some((entry) => entry[0] === bot2.cid));
  ok(snap.s.some((entry) => entry[0] === bot2.cid), 'posição do bot chega aos clientes durante a partida');
  await wait(200);
  const later = guest.inbox.find((m) => m.t === 'snap' && m.s.some((entry) => entry[0] === bot2.cid));
  ok(!!later, 'IA do bot continua enviando estados');

  host.ws.close(); guest.ws.close();
  await wait(250);
  ok(srv.rooms.size === 0, 'bots não deixam sala fantasma após todos os humanos saírem');
  await new Promise((resolve) => srv.server.close(resolve));
  console.log('\n' + pass + ' testes passaram.');
  process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
