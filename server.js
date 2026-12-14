'use strict';
// =====================================================================================
//  RFT 27 - servidor WebSocket SIMPLES (sem dependências: só o Node.js)
//
//  Rodar:   node server.js            (porta 9080, ou a variável PORT; no Render ela vem pronta)
//  Testar:  node test.js              (simula 2 jogadores e confere tudo)
//
//  O que ele faz (as MESMAS regras do servidor de salas antigo, server/rft_server.gd, agora em Node):
//    - aceita conexões WebSocket (ws://  ou  wss:// quando está atrás do Render)
//    - lista de salas, CRIAR SALA (nome, senha, campo, duração, modo), entrar na sala (com senha)
//    - lobby: times vermelho / azul / espectadores; só o REF (dono) move jogadores, muda config e começa
//    - COMEÇAR PARTIDA: avisa todo mundo; durante a partida cada um manda a posição e recebe a dos outros
//    - detecta desconexão (batimento a cada 5 s), tira o jogador da sala e passa o REF para o mais antigo
//
//  Mensagens (JSON {"t": tipo, ...}). Cliente -> servidor:
//    hello {v,id,name,level,skin}  ping {n}  list  create_room {title,field,duration,golden,locked,password}
//    join_room {id,password}  leave_room  move_player {cid,team}  room_config {field,duration,golden}
//    room_chat {text}   (chat da sala: lobby e partida)
//    claim_ball  ball_state {s:[x,y,z,vx,vy,vz]}  goal {team,scorer}   (bola: dono = quem encosta primeiro; ball_state/goal só o dono)
//    start_match  pos {x,z,vx,vz}  pause_match {on}  cancel_match  room_invite {to}   (pause/cancel só o REF)
//    AMIGOS: friends_get  friend_search {q}  friend_request {id}  friend_accept {id}  friend_decline {id}  friend_remove {id}
//    CLUBE:  club_get  club_create {name,tag,color,mode,req}  club_update {color,mode,req}  club_invite {id}
//            club_accept {club}  club_decline {club}  club_leave
//  Servidor -> cliente:
//    welcome {cid,region,online}  pong {n}  rooms {rooms,online}  room {room,you}  left {reason}
//    room_chat {cid,name,text,verified,region,tag}
//    ball_owner {o}  ball {s}  goal {team,scorer}
//    match_pause {on}  match_cancel  room_invite {from,room}   (room agora traz live e paused)
//    match_start {room}  snap {s:[[cid,x,z,vx,vz],...]}  error {code}
//    friends {friends,incoming,sent}  friend_results {q,players}  club {club,invites}  social {ok,code}
//  É o mesmo protocolo de scripts/net/online.gd, então o jogo fala com este servidor e com o antigo.
// =====================================================================================

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '9080', 10);
const REGION = process.env.REGION || 'Brasil';
const PROTOCOL = 1;
const MAX_ROOMS = 200;
const CREATE_COOLDOWN_MS = 3000;
const MAX_BAD_PASSWORDS = 5;
const SPECTATOR_SLOTS = 4;
const FIELDS = { '1x1': 1, '2x2': 2 };          // campo -> jogadores por time
const DURATIONS = [120, 180, 300, 420, 600];     // segundos
const SKIN_KEYS = ['pattern', 'c1', 'c2', 'icon', 'text', 'border', 'rot', 'bstyle', 'icolor', 'isize', 'irot'];
const TEAMS = ['red', 'blue', 'spec'];
const MAX_CONNECTIONS = 200;
const SNAP_MS = 50;            // 20 envios de posição por segundo
const SERVER_VERSION = '2026-12-13-bola-servidor';   // aparece em /health: confira se o deploy pegou
const HEARTBEAT_MS = 5000;     // a cada 5 s manda um ping; quem não responde cai
const MAX_MSGS_PER_SEC = 90;   // anti-spam (posição ~20/s + bola ~20/s quando você é o dono dela)
const MAX_FRAME = 64 * 1024;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let nextCid = 1;
const conns = new Map();       // cid -> conexão
// O chat NÃO guarda histórico: quem entra vê o chat vazio e só recebe as mensagens novas.
const BallSim = require('./ballsim.js');
const rooms = new Map();       // id da sala -> sala

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

// ---------------------------------------------------------------- WebSocket (RFC 6455)
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function wsSend(c, obj) {
  if (c.closed) return;
  try {
    c.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  } catch (e) { /* o 'close' cuida disso */ }
}

// Mensagem "perecível" (posição/bola): se o socket já tem fila grande (rede lenta), descarta em vez de empilhar.
// Assim, quando a rede volta, chega o estado ATUAL e não 3 segundos de passado.
const MAX_BACKLOG = 4096;
function wsSendLossy(c, obj) {
  if (c.closed) return;
  if (c.socket.writableLength > MAX_BACKLOG) return;
  wsSend(c, obj);
}

function wsClose(c, code) {
  if (c.closed) return;
  try {
    const p = Buffer.alloc(2); p.writeUInt16BE(code || 1000, 0);
    c.socket.write(encodeFrame(0x8, p));
  } catch (e) { /* ignora */ }
  c.socket.end();
}

// Lê quadros do buffer; devolve false se a conexão deve ser derrubada.
function readFrames(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return true;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return true;
      len = b.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (b.length < 10) return true;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME)) return false;
      len = Number(big); off = 10;
    }
    if (!masked || len > MAX_FRAME) return false;      // cliente tem que mascarar (regra do protocolo)
    if (b.length < off + 4 + len) return true;         // quadro ainda incompleto
    const key = b.subarray(off, off + 4);
    const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= key[i & 3];
    c.buf = b.subarray(off + 4 + len);
    c.alive = true;

    if (opcode === 0x8) { wsClose(c, 1000); return true; }                  // fechar
    if (opcode === 0x9) { c.socket.write(encodeFrame(0xA, data)); continue; } // ping -> pong
    if (opcode === 0xA) continue;                                             // pong (já marcou alive)
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0x0) { c.fragOp = opcode; c.frag = []; }
      c.frag.push(data);
      if (c.frag.reduce((n, x) => n + x.length, 0) > MAX_FRAME) return false;
      if (fin) {
        const whole = Buffer.concat(c.frag);
        c.frag = [];
        if (c.fragOp === 0x1) onText(c, whole.toString('utf8'));
      }
      continue;
    }
    return false;   // opcode desconhecido
  }
}

// ---------------------------------------------------------------- HTTP + upgrade
const server = http.createServer((req, res) => {
  // O Render (e o navegador) usam estes endereços para saber se o servidor está de pé.
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('RFT 27 server OK | versao ' + SERVER_VERSION + ' | chat+pausa+cancelar+bola do servidor\n');
  } else if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      online: conns.size,
      rooms: [...rooms.values()].map((r) => ({ id: r.id, title: r.title, players: r.members.length, live: r.live })),
    }));
  } else {
    res.writeHead(404); res.end();
  }
});

server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || conns.size >= MAX_CONNECTIONS) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  socket.setTimeout(0);

  const c = {
    cid: nextCid++, socket, buf: Buffer.alloc(0), frag: [], fragOp: 0,
    alive: true, closed: false, hello: false, name: 'Jogador', level: 1, skin: {}, id: '',
    room: null, lastCreate: 0, badPw: 0, x: null, z: null, vx: 0, vz: 0, count: 0, countStart: Date.now(),
  };
  conns.set(c.cid, c);
  log('conectou', 'cid=' + c.cid, '| online:', conns.size);

  const drop = () => {
    if (c.closed) return;
    c.closed = true;
    leaveRoom(c, '', false);
    conns.delete(c.cid);
    if (c.pid) pushFriendsOfFriends(c.pid);
    log('saiu', 'cid=' + c.cid, c.name, '| online:', conns.size);
  };
  socket.on('data', (d) => {
    c.buf = Buffer.concat([c.buf, d]);
    if (!readFrames(c)) { wsClose(c, 1002); socket.destroy(); }
  });
  socket.on('close', drop);
  socket.on('error', () => { socket.destroy(); drop(); });
  if (head && head.length) { c.buf = Buffer.from(head); readFrames(c); }
});

// ---------------------------------------------------------------- mensagens
function cleanName(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Jogador';
}

// O servidor não confia no cliente: só passam os campos conhecidos da skin, com texto curto.
function cleanSkin(v) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const k of SKIN_KEYS) {
    const x = v[k];
    if (typeof x === 'string') out[k] = x.slice(0, 24);
    else if (typeof x === 'number' && Number.isFinite(x)) out[k] = x;
  }
  return out;
}

function num(v, lim) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(-lim, Math.min(lim, n)) : 0;
}

const err = (c, code) => wsSend(c, { t: 'error', code });
const onlineCount = () => [...conns.values()].filter((c) => c.hello && !c.chat).length;

// ---------- salas ----------
const perTeam = (r) => FIELDS[r.field];
const cap = (r) => 2 * perTeam(r) + SPECTATOR_SLOTS;
const teamCount = (r, team) => r.members.filter((cid) => r.teams[cid] === team).length;
const modeText = (r) => (r.golden ? 'GOL DE OURO' : 'CLÁSSICO');

// Time com menos jogadores (se tiver vaga); senão espectador.
function autoTeam(r) {
  const n = perTeam(r);
  const red = teamCount(r, 'red');
  const blue = teamCount(r, 'blue');
  if (red <= blue && red < n) return 'red';
  if (blue < n) return 'blue';
  if (red < n) return 'red';
  return 'spec';
}

function summary(r) {
  const owner = conns.get(r.owner);
  return {
    id: r.id, title: r.title, host: owner ? owner.name : '', region: REGION,
    players: r.members.length, max: cap(r), field: r.field, mode: modeText(r),
    duration: r.duration, locked: r.pwHash !== '',
  };
}

function full(r) {
  return {
    id: r.id, title: r.title, field: r.field, duration: r.duration, golden: r.golden,
    locked: r.pwHash !== '', owner: r.owner, region: REGION, cap: cap(r), per_team: perTeam(r),
    live: r.live === true, paused: r.paused === true,
    members: r.members.map((cid) => {
      const p = conns.get(cid);
      return { cid, name: p ? p.name : '?', level: p ? p.level : 1, skin: p ? p.skin : {}, team: r.teams[cid] || 'spec' };
    }),
  };
}

function broadcastRoom(r) {
  const f = full(r);
  for (const cid of r.members) {
    const p = conns.get(cid);
    if (p) wsSend(p, { t: 'room', room: f, you: cid });
  }
}

function addMember(r, c) {
  r.members.push(c.cid);
  r.teams[c.cid] = autoTeam(r);
  c.room = r;
  c.x = null; c.z = null; c.vx = 0; c.vz = 0;
}

function leaveRoom(c, reason, notify = true) {
  const r = c.room;
  if (!r) return;
  c.room = null;
  if (notify) wsSend(c, { t: 'left', reason });
  r.members = r.members.filter((cid) => cid !== c.cid);
  delete r.teams[c.cid];
  log('saiu da sala', r.id, '| cid=' + c.cid, c.name, '| restam:', r.members.length);
  if (r.members.length === 0) { rooms.delete(r.id); log('sala removida', r.id); return; }
  if (r.owner === c.cid) {   // o REF saiu: passa para o jogador mais antigo (quem joga vem antes de espectador)
    r.owner = r.members.find((cid) => r.teams[cid] !== 'spec') || r.members[0];
    log('novo REF da sala', r.id, '| cid=' + r.owner);
    if (r.paused) { r.paused = false; sendRoom(r, { t: 'match_pause', on: false }); }   // sem REF a partida não fica pausada para sempre
  }
  if (r.ballOwner === c.cid) { r.ballOwner = r.live ? r.owner : -1; sendRoom(r, { t: 'ball_owner', o: r.ballOwner }); }   // a bola nunca fica sem quem simule
  broadcastRoom(r);
  r.dirty = true;
}

function validTitle(v) {
  const s = String(v == null ? '' : v).replace(/[\n\t\u0000-\u001f<>]/g, ' ').trim();
  return s.length >= 3 ? s.slice(0, 24) : '';
}

function onCreate(c, m) {
  if (c.room) return err(c, 'ja_em_sala');
  refreshSkin(c, m);
  const now = Date.now();
  if (now - c.lastCreate < CREATE_COOLDOWN_MS) return err(c, 'espere');
  const title = validTitle(m.title);
  if (!title) return err(c, 'titulo_invalido');
  const field = String(m.field || '');
  if (!Object.prototype.hasOwnProperty.call(FIELDS, field)) return err(c, 'campo_invalido');
  const duration = parseInt(m.duration, 10);
  if (!DURATIONS.includes(duration)) return err(c, 'duracao_invalida');
  let pw = '';
  if (m.locked === true) {
    pw = String(m.password == null ? '' : m.password);
    if (pw.length < 3 || pw.length > 16) return err(c, 'senha_invalida');
  }
  if (rooms.size >= MAX_ROOMS) return err(c, 'limite_salas');
  c.lastCreate = now;
  let id = '';
  while (!id || rooms.has(id)) id = crypto.randomBytes(3).toString('hex');
  const salt = crypto.randomBytes(4).toString('hex');
  const r = {
    id, title, owner: c.cid, field, duration, golden: m.golden === true, salt,
    pwHash: pw ? crypto.createHash('sha256').update(salt + pw).digest('hex') : '',
    members: [], teams: {}, live: false, dirty: false, ballOwner: -1, ball: null, ballT: 0,
  };
  rooms.set(id, r);
  addMember(r, c);
  log('sala criada', id, '"' + title + '"', field, duration + 's', r.pwHash ? '(com senha)' : '', '| REF:', c.name);
  broadcastRoom(r);
}

function onJoin(c, m) {
  if (c.room) return err(c, 'ja_em_sala');
  const r = rooms.get(String(m.id == null ? '' : m.id).toLowerCase());
  if (!r) return err(c, 'sala_inexistente');
  if (r.members.length >= cap(r)) return err(c, 'sala_cheia');
  if (r.pwHash && !(c.pid && r.invited && r.invited.has(c.pid))) {   // convidado por um amigo entra sem senha
    const pw = String(m.password == null ? '' : m.password).slice(0, 16);
    if (crypto.createHash('sha256').update(r.salt + pw).digest('hex') !== r.pwHash) {
      c.badPw++;
      return err(c, 'senha');
    }
  }
  refreshSkin(c, m);
  addMember(r, c);
  log('entrou na sala', r.id, '| cid=' + c.cid, c.name, '| jogadores:', r.members.length);
  broadcastRoom(r);
  if (r.live) {   // a partida já está rolando: quem volta entra direto nela (em vez de ficar sozinho no lobby)
    c.x = null; c.z = null;
    wsSend(c, { t: 'match_start', room: full(r) });
    wsSend(c, { t: 'ball_owner', o: r.ballOwner });
    if (r.ball) wsSend(c, { t: 'ball', s: r.ball });
    if (r.paused) wsSend(c, { t: 'match_pause', on: true });
  }
}

// Só o REF (dono) pode mexer em times e configurações.
function ownerRoom(c) {
  const r = c.room;
  if (!r) { err(c, 'fora_da_sala'); return null; }
  if (r.owner !== c.cid) { err(c, 'so_dono'); return null; }
  return r;
}

function onMove(c, m) {
  const r = ownerRoom(c);
  if (!r) return;
  const target = parseInt(m.cid, 10);
  const team = String(m.team || '');
  if (!r.members.includes(target) || !TEAMS.includes(team)) return;
  if (team !== 'spec' && r.teams[target] !== team && teamCount(r, team) >= perTeam(r)) return err(c, 'time_cheio');
  r.teams[target] = team;
  const p = conns.get(target);
  if (p) { p.x = null; p.z = null; }
  broadcastRoom(r);
}

function onConfig(c, m) {
  const r = ownerRoom(c);
  if (!r) return;
  const field = String(m.field == null ? r.field : m.field);
  const duration = m.duration == null ? r.duration : parseInt(m.duration, 10);
  if (!Object.prototype.hasOwnProperty.call(FIELDS, field)) return err(c, 'campo_invalido');
  if (!DURATIONS.includes(duration)) return err(c, 'duracao_invalida');
  if (field !== r.field) {
    if (r.members.length > 2 * FIELDS[field] + SPECTATOR_SLOTS) return err(c, 'sala_cheia');
    r.field = field;
    shrinkTeams(r);
  }
  r.duration = duration;
  r.golden = m.golden == null ? r.golden : m.golden === true;
  broadcastRoom(r);
}

// Campo menor: quem passar do limite do time vai para os espectadores (os mais novos primeiro).
function shrinkTeams(r) {
  const n = perTeam(r);
  for (const team of ['red', 'blue']) {
    let seen = 0;
    for (const cid of r.members) {
      if (r.teams[cid] === team && ++seen > n) r.teams[cid] = 'spec';
    }
  }
}

function onStart(c) {
  const r = ownerRoom(c);
  if (!r) return;
  if (teamCount(r, 'red') < 1 || teamCount(r, 'blue') < 1) return err(c, 'times_incompletos');
  r.live = true;
  r.dirty = false;
  r.ballOwner = -1; r.ball = null; r.ballT = Date.now();
  r.sim = BallSim.create(r.field);   // a bola é do SERVIDOR: uma só, igual para todos
  const f = full(r);
  for (const cid of r.members) {
    const p = conns.get(cid);
    if (p) { p.x = null; p.z = null; wsSend(p, { t: 'match_start', room: f }); }
  }
  sendRoom(r, { t: 'ball_owner', o: r.ballOwner });
  log('PARTIDA começou na sala', r.id, '| jogadores:', r.members.length);
}

// ---------- pausa, cancelamento e convite de sala ----------
function sendRoom(r, obj) { for (const cid of r.members) { const p = conns.get(cid); if (p) wsSend(p, obj); } }
function refreshSkin(c, m) { if (m.skin && typeof m.skin === 'object') c.skin = cleanSkin(m.skin); }   // skin nova vale já ao entrar na sala

function onPause(c, m) {   // só o REF, só com a partida rolando
  const r = ownerRoom(c);
  if (!r || !r.live) return;
  r.paused = m.on === true;
  sendRoom(r, { t: 'match_pause', on: r.paused });
  log(r.paused ? 'PARTIDA pausada' : 'PARTIDA retomada', 'na sala', r.id);
}

function onCancel(c) {   // só o REF: acaba a partida e todo mundo volta ao lobby da sala (ninguém sai da sala)
  const r = ownerRoom(c);
  if (!r || !r.live) return;
  r.live = false; r.paused = false; r.dirty = false; r.ballOwner = -1; r.ball = null; r.sim = null;
  for (const cid of r.members) { const p = conns.get(cid); if (p) { p.x = null; p.z = null; } }
  sendRoom(r, { t: 'match_cancel' });
  broadcastRoom(r);
  log('PARTIDA cancelada pelo REF na sala', r.id);
}

// ---------- bola: uma só para todos; quem encosta primeiro vira o "dono" e roda a física dela ----------
function setBallOwner(r, cid) { r.ballOwner = cid; sendRoom(r, { t: 'ball_owner', o: cid }); }

function onClaimBall(c) {
  const r = c.room;
  if (!r || !r.live || r.paused) return;
  const team = r.teams[c.cid];
  if (team !== 'red' && team !== 'blue') return;   // espectador não pega a bola
  const cur = r.ballOwner;
  if (cur === c.cid) return;
  const o = conns.get(cur);
  let grant = cur < 0 || !o || !r.members.includes(cur) || Date.now() - r.ballT > 1000;   // sem dono / dono sumiu / parou de mandar
  if (!grant && r.ball && c.x != null && o.x != null) {   // os dois perto: leva quem está mais perto (a margem evita ping-pong)
    const dc = Math.hypot(r.ball[0] - c.x, r.ball[2] - c.z);
    const dom = Math.hypot(r.ball[0] - o.x, r.ball[2] - o.z);
    grant = dc < dom - 0.15;
  }
  if (grant) setBallOwner(r, c.cid);
  else wsSend(c, { t: 'ball_owner', o: cur });   // recusado: volta a só ver a bola do dono
}

function onBallState(c, m) {   // só o dono manda; o servidor repassa para os outros
  const r = c.room;
  if (!r || !r.live || r.ballOwner !== c.cid || !Array.isArray(m.s) || m.s.length < 6) return;
  const s = m.s.slice(0, 6).map((v, i) => num(v, i < 3 ? 500 : 200));
  r.ball = s; r.ballT = Date.now();
  for (const cid of r.members) { if (cid === c.cid) continue; const p = conns.get(cid); if (p) wsSend(p, { t: 'ball', s }); }
}

function onGoal(c, m) {   // o dono da bola viu o gol: todos marcam o mesmo placar
  const r = c.room;
  if (!r || !r.live || r.ballOwner !== c.cid) return;
  const now = Date.now();
  if (now - (r.lastGoal || 0) < 2500) return;
  r.lastGoal = now;
  const scorer = parseInt(m.scorer, 10);
  const g = { t: 'goal', team: parseInt(m.team, 10) === 1 ? 1 : 0, scorer: Number.isFinite(scorer) ? scorer : -1 };
  for (const cid of r.members) { if (cid === c.cid) continue; const p = conns.get(cid); if (p) wsSend(p, g); }
}


// ---------- bola do servidor ----------
function discOf(c) {   // posição do disco de quem joga, adiantada pela latência (no máximo 0.12 s)
  if (c.x == null) return null;
  const age = Math.min((Date.now() - (c.posT || Date.now())) / 1000, 0.12);
  const still = Date.now() - (c.posT || 0) > 250;   // parou de mandar posição: está parado
  return { cid: c.cid, x: c.x + (still ? 0 : c.vx * age), z: c.z + (still ? 0 : c.vz * age), vx: still ? 0 : c.vx, vz: still ? 0 : c.vz };
}

function onKick(c, m) {
  const r = c.room;
  if (!r || !r.live || r.paused || !r.sim) return;
  if (r.teams[c.cid] !== 'red' && r.teams[c.cid] !== 'blue') return;
  const d = discOf(c);
  if (!d) return;
  BallSim.kick(r.sim, d, num(m.dx, 2), num(m.dz, 2), num(m.p, 40), num(m.l, 20), Date.now());
}

function onResetBall(c) {   // só o REF: bola volta ao centro
  const r = ownerRoom(c);
  if (!r || !r.live || !r.sim) return;
  BallSim.reset(r.sim);
}

let simLast = Date.now(), simAcc = 0, simTick = 0;
setInterval(() => {
  const now = Date.now();
  simAcc += Math.min((now - simLast) / 1000, 0.1); simLast = now;
  while (simAcc >= BallSim.STEP) {
    simAcc -= BallSim.STEP; simTick++;
    for (const r of rooms.values()) {
      if (!r.live || r.paused || !r.sim) continue;
      const discs = [];
      for (const cid of r.members) {
        if (r.teams[cid] !== 'red' && r.teams[cid] !== 'blue') continue;
        const d = discOf(conns.get(cid) || {});
        if (d) discs.push(d);
      }
      const ev = BallSim.step(r.sim, BallSim.STEP, discs);
      if (ev) {
        sendRoom(r, { t: 'goal', team: ev.team, scorer: ev.scorer });
        r.sim.last = -1;
        log('GOL do time', ev.team, 'na sala', r.id);
      }
      if (ev) sendRoom(r, { t: 'ball', s: BallSim.state(r.sim) });
      else if (simTick % 2 === 0) { const bm = { t: 'ball', s: BallSim.state(r.sim) }; for (const cid of r.members) { const p = conns.get(cid); if (p) wsSendLossy(p, bm); } }   // 30x por segundo
    }
  }
}, 1000 / 60);

function onRoomChat(c, m) {   // chat da sala: todos os membros veem (lobby e partida)
  const r = c.room;
  if (!r) return;
  const now = Date.now();
  if (now - (c.lastRoomChat || 0) < 700) return;   // anti-flood
  const text = String(m.text == null ? '' : m.text).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
  if (!text) return;
  c.lastRoomChat = now;
  sendRoom(r, { t: 'room_chat', cid: c.cid, name: c.name, text, verified: c.verified || '', region: c.region || 'br', tag: c.clubTag || '' });
}

function onRoomInvite(c, m) {   // qualquer membro convida; o convidado entra sem senha
  const r = c.room;
  if (!r || !c.pid) return;
  const now = Date.now();
  if (now - (c.lastInvite || 0) < 1500) return err(c, 'espere');
  c.lastInvite = now;
  const to = normId(m.to);
  if (!PID_RE.test(to) || to === c.pid) return;
  if (r.members.length >= cap(r)) return err(c, 'sala_cheia');
  if (!r.invited) r.invited = new Set();
  r.invited.add(to);
  const info = { id: r.id, title: r.title, locked: r.pwHash !== '', field: r.field, duration: r.duration, players: r.members.length, max: cap(r) };
  for (const t of connsOf(to)) if (!t.room) wsSend(t, { t: 'room_invite', from: { id: c.pid, name: c.name, level: c.level, skin: c.skin }, room: info });
}


// ---------------------------------------------------------------- AMIGOS e CLUBES
// Tudo é guardado por ID de perfil (o "#abc123" que o jogador vê). Fica em memória e também num arquivo JSON
// (DATA_FILE), então sobrevive a reinício do servidor SE o disco for permanente (volume do Fly / disco do Render).
// Sem disco permanente, um novo deploy zera amigos e clubes (as salas já eram assim).
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'rft_data.json');
const PID_RE = /^[0-9a-f]{6}$/;
const MAX_CLUB_MEMBERS = 20;
const CLUB_REQS = [0, 50, 100, 250, 500, 1000];
const MAX_INCOMING = 50;
const MAX_INVITES = 10;

const players = new Map();      // id -> {id, name, level, skin}  (todo jogador que já entrou)
const friendsOf = new Map();    // id -> Set(id)
const incoming = new Map();     // id -> Set(id)   pedidos de amizade recebidos
const clubs = new Map();        // clubId -> {id, name, tag, color, mode, req, owner, members: [id]}
const clubOf = new Map();       // id do jogador -> clubId
const clubInvites = new Map();  // id do jogador -> Set(clubId)

const setOf = (map, k) => map.get(k) || new Set();
function addTo(map, k, v) { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(v); }
const toObj = (map) => { const o = {}; for (const [k, v] of map) if (v.size) o[k] = [...v]; return o; };

function loadData() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const p of d.players || []) players.set(p.id, p);
    for (const [k, v] of Object.entries(d.friends || {})) friendsOf.set(k, new Set(v));
    for (const [k, v] of Object.entries(d.incoming || {})) incoming.set(k, new Set(v));
    for (const cl of d.clubs || []) { clubs.set(cl.id, cl); for (const id of cl.members) clubOf.set(id, cl.id); }
    for (const [k, v] of Object.entries(d.invites || {})) clubInvites.set(k, new Set(v));
    log('dados carregados:', players.size, 'jogadores,', clubs.size, 'clubes');
  } catch (e) { /* primeira vez: arquivo ainda não existe */ }
}

let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}
function saveNow() {
  try {
    const data = JSON.stringify({
      players: [...players.values()], friends: toObj(friendsOf), incoming: toObj(incoming),
      clubs: [...clubs.values()], invites: toObj(clubInvites),
    });
    fs.writeFileSync(DATA_FILE + '.tmp', data);
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { log('não consegui salvar os dados:', e.message); }
}

// conexões de jogo (a conexão do chat não conta como "online")
const connsOf = (pid) => [...conns.values()].filter((c) => c.pid === pid && c.hello && !c.chat && !c.closed);
const isOnline = (pid) => connsOf(pid).length > 0;

function pub(pid) {
  const p = players.get(pid);
  return p ? { id: p.id, name: p.name, level: p.level, skin: p.skin, online: isOnline(pid) } : null;
}
const pubs = (ids) => [...ids].map(pub).filter(Boolean);

const social = (c, ok, code) => wsSend(c, { t: 'social', ok, code });
const normId = (v) => String(v == null ? '' : v).trim().replace(/^#/, '').toLowerCase().slice(0, 12);

function registerPlayer(c) {
  if (!PID_RE.test(c.id)) { c.pid = ''; return; }
  c.pid = c.id;
  const now = { id: c.pid, name: c.name, level: c.level, skin: c.skin };
  const old = players.get(c.pid);
  if (!old || JSON.stringify(old) !== JSON.stringify(now)) { players.set(c.pid, now); saveSoon(); }
}

// ---------- amigos ----------
function friendsState(pid) {
  const sent = [];
  for (const [to, set] of incoming) if (set.has(pid)) sent.push(to);
  return { t: 'friends', friends: pubs(setOf(friendsOf, pid)), incoming: pubs(setOf(incoming, pid)), sent };
}
function pushFriends(pid) {
  const cs = connsOf(pid);
  if (!cs.length) return;
  const st = friendsState(pid);
  for (const c of cs) wsSend(c, st);
}
function pushFriendsOfFriends(pid) { for (const f of setOf(friendsOf, pid)) pushFriends(f); }   // bolinha online/offline

function makeFriends(a, b) {
  addTo(friendsOf, a, b); addTo(friendsOf, b, a);
  setOf(incoming, a).delete(b); setOf(incoming, b).delete(a);
  saveSoon(); pushFriends(a); pushFriends(b);
}

function onFriendSearch(c, m) {
  const q = String(m.q == null ? '' : m.q).trim().replace(/^#/, '').toLowerCase().slice(0, 16);
  const out = [];
  if (q.length >= 2) {
    for (const p of players.values()) {
      if (p.id === c.pid) continue;
      if (p.id === q || p.name.toLowerCase().includes(q)) out.push(pub(p.id));
    }
    out.sort((x, y) => (y.online - x.online) || (y.id === q) - (x.id === q));
  }
  wsSend(c, { t: 'friend_results', q, players: out.slice(0, 8) });
}

function onFriendRequest(c, m) {
  if (!c.pid) return social(c, false, 'sem_perfil');
  const to = normId(m.id);
  if (to === c.pid) return social(c, false, 'voce_mesmo');
  if (!players.has(to)) return social(c, false, 'jogador_inexistente');
  if (setOf(friendsOf, c.pid).has(to)) return pushFriends(c.pid);
  if (setOf(incoming, c.pid).has(to)) { makeFriends(c.pid, to); return social(c, true, 'amigo_adicionado'); }   // ele já tinha te pedido
  if (setOf(incoming, to).has(c.pid)) return social(c, true, 'pedido_enviado');
  if (setOf(incoming, to).size >= MAX_INCOMING) return social(c, false, 'pedidos_demais');
  addTo(incoming, to, c.pid);
  saveSoon(); pushFriends(to); pushFriends(c.pid);
  social(c, true, 'pedido_enviado');
}

function onFriendAnswer(c, m, yes) {
  if (!c.pid) return;
  const from = normId(m.id);
  if (!setOf(incoming, c.pid).has(from)) return pushFriends(c.pid);
  if (yes) return makeFriends(c.pid, from);
  incoming.get(c.pid).delete(from);
  saveSoon(); pushFriends(c.pid); pushFriends(from);
}

function onFriendRemove(c, m) {
  if (!c.pid) return;
  const other = normId(m.id);
  setOf(friendsOf, c.pid).delete(other); setOf(friendsOf, other).delete(c.pid);
  saveSoon(); pushFriends(c.pid); pushFriends(other);
}

// ---------- clube ----------
const cleanColor = (v) => (/^[0-9a-fA-F]{6}$/.test(String(v)) ? String(v).toLowerCase() : '8a4fe0');
const cleanMode = (v) => (parseInt(v, 10) === 1 ? 1 : 0);
const cleanReq = (v) => { const n = parseInt(v, 10); return CLUB_REQS.includes(n) ? n : 0; };

function clubView(cl) {
  return {
    id: cl.id, name: cl.name, tag: cl.tag, color: cl.color, mode: cl.mode, req: cl.req, owner: cl.owner, max: MAX_CLUB_MEMBERS,
    members: cl.members.map((id) => Object.assign(pub(id) || { id, name: '?', level: 1, skin: {}, online: false }, { role: id === cl.owner ? 'DONO' : 'MEMBRO' })),
  };
}
function clubState(pid) {
  const cl = clubs.get(clubOf.get(pid));
  const invites = [...setOf(clubInvites, pid)].map((id) => clubs.get(id)).filter(Boolean).map((k) => {
    const o = players.get(k.owner);
    return { id: k.id, name: k.name, tag: k.tag, color: k.color, members: k.members.length, owner: o ? o.name : '?' };
  });
  return { t: 'club', club: cl ? clubView(cl) : null, invites };
}
function pushClub(pid) {
  const cs = connsOf(pid);
  if (!cs.length) return;
  const st = clubState(pid);
  for (const c of cs) wsSend(c, st);
}
const pushClubMembers = (cl) => { for (const id of cl.members) pushClub(id); };

function myClub(c) {
  if (!c.pid) { social(c, false, 'sem_perfil'); return null; }
  return clubs.get(clubOf.get(c.pid)) || null;
}
function ownedClub(c) {
  const cl = myClub(c);
  if (!cl) { if (c.pid) social(c, false, 'sem_clube'); return null; }
  if (cl.owner !== c.pid) { social(c, false, 'so_dono_clube'); return null; }
  return cl;
}

function onClubCreate(c, m) {
  if (!c.pid) return social(c, false, 'sem_perfil');
  if (clubOf.has(c.pid)) return social(c, false, 'ja_em_clube');
  const name = String(m.name == null ? '' : m.name).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
  const tag = String(m.tag == null ? '' : m.tag).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4);
  if (name.length < 3) return social(c, false, 'nome_clube_invalido');
  if (tag.length < 2) return social(c, false, 'tag_invalida');
  for (const k of clubs.values()) if (k.name.toLowerCase() === name.toLowerCase()) return social(c, false, 'nome_clube_em_uso');
  let id = '';
  while (!id || clubs.has(id)) id = crypto.randomBytes(3).toString('hex');
  const cl = { id, name, tag, color: cleanColor(m.color), mode: cleanMode(m.mode), req: cleanReq(m.req), owner: c.pid, members: [c.pid] };
  clubs.set(id, cl); clubOf.set(c.pid, id);
  clubInvites.delete(c.pid);
  log('clube criado', id, '"' + name + '"', '[' + tag + ']', '| dono:', c.name);
  saveSoon(); pushClub(c.pid);
  social(c, true, 'clube_criado');
}

function onClubUpdate(c, m) {
  const cl = ownedClub(c);
  if (!cl) return;
  if (m.color != null) cl.color = cleanColor(m.color);
  if (m.mode != null) cl.mode = cleanMode(m.mode);
  if (m.req != null) cl.req = cleanReq(m.req);
  saveSoon(); pushClubMembers(cl);
}

function onClubInvite(c, m) {
  const cl = ownedClub(c);
  if (!cl) return;
  const to = normId(m.id);
  if (!players.has(to)) return social(c, false, 'jogador_inexistente');
  if (clubOf.has(to)) return social(c, false, 'alvo_em_clube');
  if (cl.members.length >= MAX_CLUB_MEMBERS) return social(c, false, 'clube_cheio');
  if (setOf(clubInvites, to).has(cl.id)) return social(c, false, 'ja_convidado');
  if (setOf(clubInvites, to).size >= MAX_INVITES) return social(c, false, 'convites_demais');
  addTo(clubInvites, to, cl.id);
  saveSoon(); pushClub(to);
  social(c, true, 'convite_enviado');
}

function onClubAnswer(c, m, yes) {
  if (!c.pid) return social(c, false, 'sem_perfil');
  const id = String(m.club == null ? '' : m.club).toLowerCase();
  const inv = setOf(clubInvites, c.pid);
  const cl = clubs.get(id);
  if (!inv.has(id) || !cl) { inv.delete(id); pushClub(c.pid); return social(c, false, 'convite_invalido'); }
  if (!yes) { inv.delete(id); saveSoon(); return pushClub(c.pid); }
  if (clubOf.has(c.pid)) return social(c, false, 'ja_em_clube');
  if (cl.members.length >= MAX_CLUB_MEMBERS) return social(c, false, 'clube_cheio');
  cl.members.push(c.pid); clubOf.set(c.pid, cl.id);
  clubInvites.delete(c.pid);
  saveSoon(); pushClubMembers(cl);
  social(c, true, 'entrou_no_clube');
}

function leaveClub(pid) {
  const cl = clubs.get(clubOf.get(pid));
  if (!cl) return;
  cl.members = cl.members.filter((id) => id !== pid);
  clubOf.delete(pid);
  if (cl.members.length === 0) {
    clubs.delete(cl.id);
    for (const set of clubInvites.values()) set.delete(cl.id);
    log('clube removido', cl.id);
  } else {
    if (cl.owner === pid) cl.owner = cl.members[0];   // o mais antigo vira dono
    pushClubMembers(cl);
  }
  saveSoon(); pushClub(pid);
}

// ---------------------------------------------------------------- identidade via Supabase (opcional)
// Com SUPABASE_URL + SUPABASE_KEY (a chave PUBLISHABLE, a mesma do jogo; NUNCA a service_role) o servidor
// confere o token (JWT) que o jogo manda no hello e usa o nick/ID/nível/skin que estão no banco, não o que o
// cliente diz. REQUIRE_AUTH=1 recusa quem não tiver login válido.
const SUPA_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPA_KEY = process.env.SUPABASE_KEY || '';
const AUTH_ON = !!(SUPA_URL && SUPA_KEY);
const REQUIRE_AUTH = AUTH_ON && process.env.REQUIRE_AUTH === '1';

async function supaGet(pathAndQuery, token) {
  const r = await fetch(SUPA_URL + pathAndQuery, {
    headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + token, Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) return null;
  return r.json();
}

async function supaRpc(fn, token) {
  const r = await fetch(SUPA_URL + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}', signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) return null;
  return r.json();
}

// Selo de verificado e clube do jogador (vêm do banco, não do cliente). Se a migration da etapa 3 não foi
// aplicada ou der erro, devolve vazio e o chat funciona normal (sem selo, sem canal CLUBE).
async function loadExtras(token) {
  try {
    const d = await supaRpc('rft_me_json', token);
    if (!d || typeof d !== 'object') return { verified: '', club: null };
    const cl = d.club && d.club.name ? d.club : null;
    return {
      verified: String(d.verified || '').replace(/[^a-z]/g, '').slice(0, 20),
      club: cl ? { name: String(cl.name).slice(0, 24), tag: String(cl.tag || '').slice(0, 6) } : null,
    };
  } catch (e) { return { verified: '', club: null }; }
}

// Devolve { uid, code, nick, level, skin } ou null se o token não vale / o jogador ainda não tem perfil.
async function verifyToken(token) {
  if (!AUTH_ON || !token || token.length > 4096) return null;
  try {
    const user = await supaGet('/auth/v1/user', token);
    if (!user || !user.id || !/^[0-9a-f-]{36}$/i.test(user.id)) return null;
    const rows = await supaGet('/rest/v1/profiles?select=nickname,player_id,level,skin&id=eq.' + user.id, token);
    if (!Array.isArray(rows) || !rows[0] || !rows[0].nickname) return null;
    return { uid: user.id, code: String(rows[0].player_id), nick: String(rows[0].nickname),
             level: rows[0].level, skin: rows[0].skin };
  } catch (e) { log('verifyToken falhou:', e.message); return null; }
}

async function onHello(c, m) {
  if (Number(m.v) !== PROTOCOL) { err(c, 'versao'); wsClose(c, 1008); return; }
  if (c.helloBusy || c.hello) return;
  c.helloBusy = true;
  const ident = AUTH_ON ? await verifyToken(String(m.token || '')) : null;
  if (c.closed) return;
  const extras = ident ? await loadExtras(String(m.token || '')) : { verified: '', club: null };
  if (c.closed) return;
  if (AUTH_ON && !ident && REQUIRE_AUTH) { err(c, 'auth'); wsClose(c, 1008); return; }
  c.hello = true;
  if (ident) {
    c.uid = ident.uid; c.id = ident.code; c.name = cleanName(ident.nick);
    c.level = Math.max(1, Math.min(999, parseInt(ident.level, 10) || 1)); c.skin = cleanSkin(ident.skin);
  } else {
    c.id = String(m.id || '').slice(0, 12);
    c.name = cleanName(m.name);
    c.level = Math.max(1, Math.min(999, parseInt(m.level, 10) || 1));
    c.skin = cleanSkin(m.skin);
  }
  c.verified = extras.verified;
  c.clubTag = extras.club ? extras.club.tag : '';
  c.clubKey = extras.club ? extras.club.name.toLowerCase() : '';
  c.region = ['br', 'us', 'es'].includes(String(m.region)) ? String(m.region) : 'br';   // bandeira = idioma escolhido (só visual)
  registerPlayer(c);
  wsSend(c, { t: 'welcome', cid: c.cid, region: REGION, online: onlineCount(), ver: SERVER_VERSION });
  if (c.pending && c.pending.length) {   // mensagens que chegaram junto com o hello (ex.: chat_join)
    const q = c.pending; c.pending = null;
    for (const txt of q) { if (c.closed) break; onText(c, txt); }
  }
  log('hello', 'cid=' + c.cid, c.name, ident ? '(verificado)' : '(sem verificação)');
  if (c.pid) { pushFriends(c.pid); pushClub(c.pid); pushFriendsOfFriends(c.pid); }
}

function onText(c, text) {
  // anti-spam: mais de MAX_MSGS_PER_SEC mensagens por segundo derruba a conexão
  const now = Date.now();
  if (now - c.countStart >= 1000) { c.countStart = now; c.count = 0; }
  if (++c.count > MAX_MSGS_PER_SEC) { wsClose(c, 1008); c.socket.destroy(); return; }

  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  const t = String(m.t || '');

  if (t === 'hello') { onHello(c, m); return; }
  if (!c.hello) {
    // o hello ainda está conferindo o login: guarda as primeiras mensagens e processa quando terminar
    if (c.helloBusy) { (c.pending = c.pending || []).length < 20 && c.pending.push(text); }
    return;   // sem hello nem hello em andamento ninguém faz nada
  }

  switch (t) {
    case 'chat_join':
      c.chat = true;
      wsSend(c, { t: 'chat_ready', fresh: true });   // fresh = não manda histórico: o chat começa vazio a cada vez que o jogo abre
      break;
    case 'chat': {
      const ch = m.ch === 'global' ? 'global' : (m.ch === 'club' ? 'club' : 'br');
      const text = String(m.text || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e]/g, '').trim().slice(0, 120);
      if (!c.chat || !text || Date.now() - (c.lastChat || 0) < 1500) break;   // anti-flood
      if (ch === 'club' && !c.clubKey) break;                                   // sem clube não tem canal CLUBE
      c.lastChat = Date.now();
      const msg = { t: 'chat', ch, name: c.name, text, verified: c.verified || '', region: c.region || 'br', tag: c.clubTag || '', ts: Date.now() };
      if (ch === 'club') {
        for (const other of conns.values()) if (other.chat && other.clubKey === c.clubKey) wsSend(other, msg);
      } else {
        for (const other of conns.values()) if (other.chat) wsSend(other, msg);
      }
      break;
    }
    case 'ping': wsSend(c, { t: 'pong', n: parseInt(m.n, 10) || 0 }); break;
    case 'friends_get': if (c.pid) pushFriends(c.pid); break;
    case 'friend_search': onFriendSearch(c, m); break;
    case 'friend_request': onFriendRequest(c, m); break;
    case 'friend_accept': onFriendAnswer(c, m, true); break;
    case 'friend_decline': onFriendAnswer(c, m, false); break;
    case 'friend_remove': onFriendRemove(c, m); break;
    case 'club_get': if (c.pid) pushClub(c.pid); break;
    case 'club_create': onClubCreate(c, m); break;
    case 'club_update': onClubUpdate(c, m); break;
    case 'club_invite': onClubInvite(c, m); break;
    case 'club_accept': onClubAnswer(c, m, true); break;
    case 'club_decline': onClubAnswer(c, m, false); break;
    case 'club_leave': leaveClub(c.pid); break;
    case 'list': wsSend(c, { t: 'rooms', rooms: [...rooms.values()].map(summary), online: onlineCount() }); break;
    case 'create_room': onCreate(c, m); break;
    case 'join_room': onJoin(c, m); if (c.badPw > MAX_BAD_PASSWORDS) c.socket.destroy(); break;
    case 'leave_room': leaveRoom(c, 'saiu'); break;
    case 'move_player': onMove(c, m); break;
    case 'room_config': onConfig(c, m); break;
    case 'start_match': onStart(c); break;
    case 'pause_match': onPause(c, m); break;
    case 'room_chat': onRoomChat(c, m); break;
    case 'kick': onKick(c, m); break;
    case 'reset_ball': onResetBall(c); break;
    case 'claim_ball': case 'ball_state': case 'goal': break;   // protocolo antigo (bola do dono): a bola agora é do servidor
    case 'cancel_match': onCancel(c); break;
    case 'room_invite': onRoomInvite(c, m); break;
    case 'pos': {
      // posição só vale durante a partida e para quem joga (espectador não manda)
      const r = c.room;
      if (r && r.live && (r.teams[c.cid] === 'red' || r.teams[c.cid] === 'blue')) {
        c.x = num(m.x, 500); c.z = num(m.z, 500);
        c.vx = num(m.vx, 100); c.vz = num(m.vz, 100); c.posT = Date.now();
        r.dirty = true;
      }
      break;
    }
    default: break;
  }
}

// ---------------------------------------------------------------- loops
const r3 = (v) => Math.round(v * 1000) / 1000;

// Durante a partida: 20x por segundo manda a todos da sala a posição dos jogadores (menos a própria).
setInterval(() => {
  for (const r of rooms.values()) {
    if (!r.live || !r.dirty) continue;
    r.dirty = false;
    const states = r.members.map((cid) => conns.get(cid)).filter((p) => p && p.x !== null);
    for (const cid of r.members) {
      const to = conns.get(cid);
      if (!to) continue;
      const s = states.filter((p) => p !== to).map((p) => [p.cid, r3(p.x), r3(p.z), r3(p.vx), r3(p.vz)]);
      if (s.length) wsSendLossy(to, { t: 'snap', s });
    }
  }
}, SNAP_MS);

// Batimento: manda ping a cada 5 s; quem não respondeu desde o último é considerado caído.
setInterval(() => {
  for (const c of conns.values()) {
    if (c.alive) c.missed = 0; else c.missed = (c.missed || 0) + 1;
    if (c.missed >= 3) { log('sem resposta, derrubando', 'cid=' + c.cid, c.name); c.socket.destroy(); continue; }
    c.alive = false;
    try { c.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch (e) { /* ignora */ }
  }
}, HEARTBEAT_MS);

function start() {
  loadData();
  server.listen(PORT, '0.0.0.0', () => log('RFT 27 server ouvindo na porta', PORT, '| região:', REGION));
}

if (require.main === module) {
  start();
  process.on('SIGTERM', () => { log('desligando...'); saveNow(); server.close(); process.exit(0); });
}

module.exports = { server, start, conns, rooms, PORT, players, clubs, saveNow };
