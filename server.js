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
//    start_match  pos {x,z,vx,vz,b?}  ball_claim  goal {team,sc}
//  Servidor -> cliente:
//    welcome {cid,region,online}  pong {n}  rooms {rooms,online}  room {room,you}  left {reason}
//    match_start {room}  snap {s:[[cid,x,z,vx,vz],...]}  error {code}
//  É o mesmo protocolo de scripts/net/online.gd, então o jogo fala com este servidor e com o antigo.
// =====================================================================================

const http = require('http');
const crypto = require('crypto');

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
const SNAP_MS = 33;            // ~30 envios de posição por segundo
const BALL_HOLD_MS = 100;      // depois de pegar a bola, ninguém tira de você por este tempo (evita briga de dono)
const HEARTBEAT_MS = 5000;     // a cada 5 s manda um ping; quem não responde cai
const MAX_MSGS_PER_SEC = 90;   // anti-spam (a posição usa ~30 por segundo)
const MAX_FRAME = 64 * 1024;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let nextCid = 1;
let nextBotCid = 1000000;
const conns = new Map();       // cid -> conexão
const chatHistory = { br: [], global: [] };   // últimas mensagens (somem se o servidor reiniciar)
const CHAT_KEEP = 30;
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
    res.end('RFT 27 server OK\n');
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
    members: r.members.map((cid) => {
      const p = conns.get(cid);
      const bot = r.bots && r.bots[cid];
      return { cid, name: p ? p.name : (bot ? bot.name : '?'), level: p ? p.level : 1, skin: p ? p.skin : {}, team: r.teams[cid] || 'spec', is_bot: !!bot };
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
  r.teams[c.cid] = 'spec';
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
  // Bots não mantêm uma sala viva quando o último jogador humano sai.
  if (!r.members.some((cid) => conns.has(cid))) { rooms.delete(r.id); log('sala removida (sem jogadores humanos)', r.id); return; }
  if (r.owner === c.cid) { r.owner = r.members.find((cid) => conns.has(cid)) || r.members[0]; log('novo REF da sala', r.id, '| cid=' + r.owner); }   // o mais antigo vira o REF
  if (r.live && r.ball.owner === c.cid) {   // quem simulava a bola saiu: a bola passa para outro jogador
    r.ball.owner = pickBallOwner(r);
    r.ball.at = 0;
    broadcastBallOwner(r);
  }
  broadcastRoom(r);
  r.dirty = true;
}

function validTitle(v) {
  const s = String(v == null ? '' : v).replace(/[\n\t\u0000-\u001f<>]/g, ' ').trim();
  return s.length >= 3 ? s.slice(0, 24) : '';
}

function onCreate(c, m) {
  if (c.room) return err(c, 'ja_em_sala');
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
    members: [], teams: {}, bots: {}, botStates: {}, live: false, dirty: false,
    ball: { owner: null, state: null, at: 0, dirty: false },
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
  if (r.pwHash) {
    const pw = String(m.password == null ? '' : m.password).slice(0, 16);
    if (crypto.createHash('sha256').update(r.salt + pw).digest('hex') !== r.pwHash) {
      c.badPw++;
      return err(c, 'senha');
    }
  }
  addMember(r, c);
  log('entrou na sala', r.id, '| cid=' + c.cid, c.name, '| jogadores:', r.members.length);
  broadcastRoom(r);
}

// Bots são jogadores virtuais controlados pelo servidor; não ocupam uma conexão real.
function onAddBot(c) {
  const r = ownerRoom(c);
  if (!r || r.live) return;
  if (r.members.length >= cap(r)) return err(c, 'sala_cheia');
  const red = teamCount(r, 'red'), blue = teamCount(r, 'blue');
  const hostTeam = r.teams[c.cid] || 'spec';
  let team = hostTeam === 'red' ? 'blue' : (hostTeam === 'blue' ? 'red' : 'blue');
  if (teamCount(r, team) >= perTeam(r)) team = team === 'blue' ? 'red' : 'blue';
  if (teamCount(r, team) >= perTeam(r)) return err(c, 'time_cheio');
  const id = nextBotCid--;
  const n = Object.keys(r.bots).length + 1;
  r.members.push(id);
  r.teams[id] = team;
  r.bots[id] = { name: 'Bot ' + n };
  r.botStates[id] = { x: team === 'red' ? -5.5 : 5.5, z: 0, vx: 0, vz: 0 };
  broadcastRoom(r);
}

function onRemoveBot(c, m) {
  const r = ownerRoom(c);
  if (!r || r.live) return;
  const id = Number(m.cid);
  if (!r.bots[id]) return;
  delete r.bots[id]; delete r.botStates[id]; delete r.teams[id];
  r.members = r.members.filter((cid) => cid !== id);
  broadcastRoom(r);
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
  else if (r.botStates[target]) r.botStates[target] = { x: team === 'red' ? -5.5 : 5.5, z: 0, vx: 0, vz: 0 };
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

// Quem simula a bola no começo: o REF se ele joga; senão o primeiro jogador de time.
function pickBallOwner(r) {
  const isPlayer = (cid) => r.teams[cid] === 'red' || r.teams[cid] === 'blue';
  if (isPlayer(r.owner)) return r.owner;
  const p = r.members.find(isPlayer);
  return p === undefined ? null : p;
}

function broadcastBallOwner(r) {
  const o = r.ball.owner === null ? -1 : r.ball.owner;
  for (const cid of r.members) {
    const p = conns.get(cid);
    if (p) wsSend(p, { t: 'ball_owner', o });
  }
}

// Quem encosta na bola (ou aperta chute perto dela) pede a bola; o servidor decide quem é o dono.
function onBallClaim(c) {
  const r = c.room;
  if (!r || !r.live) return;
  if (r.teams[c.cid] !== 'red' && r.teams[c.cid] !== 'blue') return;
  const b = r.ball;
  if (b.owner === c.cid) return;
  const now = Date.now();
  if (b.owner !== null && conns.has(b.owner) && now - b.at < BALL_HOLD_MS) {
    wsSend(c, { t: 'ball_owner', o: b.owner });   // recusado: continua com quem pegou primeiro
    return;
  }
  b.owner = c.cid;
  b.at = now;
  broadcastBallOwner(r);
}

function onGoal(c, m) {
  const r = c.room;
  if (!r || !r.live || r.ball.owner !== c.cid) return;
  const team = Number(m.team) === 1 ? 1 : 0;
  const sc = parseInt(m.sc, 10);
  for (const cid of r.members) {
    const p = conns.get(cid);
    if (p && p !== c) wsSend(p, { t: 'goal', team, sc: Number.isFinite(sc) ? sc : -1 });
  }
}

function onStart(c) {
  const r = ownerRoom(c);
  if (!r) return;
  if (teamCount(r, 'red') < 1 || teamCount(r, 'blue') < 1) return err(c, 'times_incompletos');
  r.live = true;
  r.dirty = false;
  r.ball = { owner: pickBallOwner(r), state: null, at: 0, dirty: false };
  for (const [id, bot] of Object.entries(r.bots)) {
    const team = r.teams[id];
    r.botStates[id] = { x: team === 'red' ? -5.5 : 5.5, z: 0, vx: 0, vz: 0 };
  }
  r.dirty = true;
  const f = full(r);
  for (const cid of r.members) {
    const p = conns.get(cid);
    if (p) { p.x = null; p.z = null; wsSend(p, { t: 'match_start', room: f }); }
  }
  broadcastBallOwner(r);
  log('PARTIDA começou na sala', r.id, '| jogadores:', r.members.length);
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

  if (t === 'hello') {
    if (Number(m.v) !== PROTOCOL) { err(c, 'versao'); wsClose(c, 1008); return; }
    c.hello = true;
    c.id = String(m.id || '').slice(0, 12);
    c.name = cleanName(m.name);
    c.level = Math.max(1, Math.min(999, parseInt(m.level, 10) || 1));
    c.skin = cleanSkin(m.skin);
    wsSend(c, { t: 'welcome', cid: c.cid, region: REGION, online: onlineCount() });
    log('hello', 'cid=' + c.cid, c.name);
    return;
  }
  if (!c.hello) return;   // antes do hello ninguém faz nada

  switch (t) {
    case 'chat_join':
      c.chat = true;
      wsSend(c, { t: 'chat_ready' });
      for (const ch of Object.keys(chatHistory)) for (const msg of chatHistory[ch]) wsSend(c, msg);
      break;
    case 'chat': {
      const ch = m.ch === 'global' ? 'global' : 'br';
      const text = String(m.text || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e]/g, '').trim().slice(0, 120);
      if (!c.chat || !text || Date.now() - (c.lastChat || 0) < 1500) break;   // anti-flood
      c.lastChat = Date.now();
      const msg = { t: 'chat', ch, name: c.name, text };
      chatHistory[ch].push(msg);
      if (chatHistory[ch].length > CHAT_KEEP) chatHistory[ch].shift();
      for (const other of conns.values()) if (other.chat) wsSend(other, msg);
      break;
    }
    case 'ping': wsSend(c, { t: 'pong', n: parseInt(m.n, 10) || 0 }); break;
    case 'list': wsSend(c, { t: 'rooms', rooms: [...rooms.values()].map(summary), online: onlineCount() }); break;
    case 'create_room': onCreate(c, m); break;
    case 'join_room': onJoin(c, m); if (c.badPw > MAX_BAD_PASSWORDS) c.socket.destroy(); break;
    case 'leave_room': leaveRoom(c, 'saiu'); break;
    case 'move_player': onMove(c, m); break;
    case 'add_bot': onAddBot(c); break;
    case 'remove_bot': onRemoveBot(c, m); break;
    case 'room_config': onConfig(c, m); break;
    case 'start_match': onStart(c); break;
    case 'ball_claim': onBallClaim(c); break;
    case 'goal': onGoal(c, m); break;
    case 'pos': {
      // posição só vale durante a partida e para quem joga (espectador não manda)
      const r = c.room;
      if (r && r.live && (r.teams[c.cid] === 'red' || r.teams[c.cid] === 'blue')) {
        c.x = num(m.x, 500); c.z = num(m.z, 500);
        c.vx = num(m.vx, 100); c.vz = num(m.vz, 100);
        r.dirty = true;
        // o dono da bola manda junto o estado dela: [x, y, z, vx, vy, vz]
        if (Array.isArray(m.b) && m.b.length === 6 && r.ball.owner === c.cid) {
          r.ball.state = [num(m.b[0], 500), num(m.b[1], 50), num(m.b[2], 500), num(m.b[3], 100), num(m.b[4], 100), num(m.b[5], 100)];
          r.ball.dirty = true;
        }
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
    const sendBall = r.ball.dirty && r.ball.state;
    r.ball.dirty = false;
    const states = r.members.map((cid) => {
      const p = conns.get(cid);
      if (p && p.x !== null) return { cid: p.cid, x: p.x, z: p.z, vx: p.vx, vz: p.vz };
      const bot = r.botStates[cid];
      return bot ? { cid: Number(cid), ...bot } : null;
    }).filter(Boolean);
    for (const cid of r.members) {
      const to = conns.get(cid);
      if (!to) continue;
      const s = states.filter((p) => p.cid !== cid).map((p) => [p.cid, r3(p.x), r3(p.z), r3(p.vx), r3(p.vz)]);
      const msg = { t: 'snap', s };
      if (sendBall && r.ball.owner !== cid) msg.b = r.ball.state.map(r3);   // o dono não recebe a própria bola de volta
      if (s.length || msg.b) wsSend(to, msg);
    }
  }
}, SNAP_MS);

// IA simples dos bots: aproxima-se da bola (ou do centro enquanto ela ainda não foi sincronizada).
setInterval(() => {
  for (const r of rooms.values()) {
    if (!r.live || !Object.keys(r.bots).length) continue;
    const targetX = r.ball.state ? r.ball.state[0] : 0;
    const targetZ = r.ball.state ? r.ball.state[2] : 0;
    for (const [rawId, bot] of Object.entries(r.bots)) {
      const id = Number(rawId), st = r.botStates[id];
      if (!st) continue;
      const dx = targetX - st.x, dz = targetZ - st.z;
      const dist = Math.hypot(dx, dz);
      const speed = Math.min(4.2, dist * 1.8);
      st.vx = dist > 0.08 ? dx / dist * speed : 0;
      st.vz = dist > 0.08 ? dz / dist * speed : 0;
      st.x = Math.max(-8.5, Math.min(8.5, st.x + st.vx * 0.05));
      st.z = Math.max(-5.5, Math.min(5.5, st.z + st.vz * 0.05));
      r.dirty = true;
    }
  }
}, 50);

// Batimento: manda ping a cada 5 s; quem não respondeu desde o último é considerado caído.
setInterval(() => {
  for (const c of conns.values()) {
    if (!c.alive) { log('sem resposta, derrubando', 'cid=' + c.cid, c.name); c.socket.destroy(); continue; }
    c.alive = false;
    try { c.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch (e) { /* ignora */ }
  }
}, HEARTBEAT_MS);

function start() {
  server.listen(PORT, '0.0.0.0', () => log('RFT 27 server ouvindo na porta', PORT, '| região:', REGION));
}

if (require.main === module) {
  start();
  process.on('SIGTERM', () => { log('desligando...'); server.close(); process.exit(0); });
}

module.exports = { server, start, conns, rooms, PORT };
