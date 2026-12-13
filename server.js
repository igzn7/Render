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
//    room_chat {cid,name,text}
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
const chatHistory = { br: [], global: [] };   // últimas mensagens (somem se o servidor reiniciar)
const CHAT_KEEP = 30;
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

function onGoal(c, m) {   // o dono da bola viu o gol: todos marcam o mesmo 
