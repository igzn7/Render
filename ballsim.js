'use strict';
// Bola do servidor: UMA bola por sala, simulada aqui (autoridade do servidor).
// Os celulares só mandam a posição do próprio disco e pedidos de chute; todo mundo vê a mesma bola.
// Números copiados do jogo (ball.gd / player.gd / goal.tscn); plano do campo = (x, z), y = altura (balão).

const R = 0.22;               // raio da bola
const DISC_R = 0.52;          // raio do disco
const DAMP = 1.0;             // amortecimento (linear_damp)
const MAX_SPEED = 26.0;
const WALL_BOUNCE = 0.5, WALL_BOUNCE_HOT = 0.85, WALL_BOUNCE_MIN = 0.8;
const HOT_TIME = 1.0;         // depois de um chute a bola fica "viva"
const CONTACT_GAIN = 1.1, CONTACT_ADD = 0.6;   // sem chute, a bola não sai mais rápida que isto
const KICK_REACH = 1.25;      // reach do jogo = 0.86; folga para a latência
const WALL_KICK_BOOST = 1.45, WALL_KICK_REACH = 0.55;
const GRAVITY = 18.0;
const GOAL_MOUTH = 2.8;       // |z| máximo (centro da bola) para entrar no gol
const GOAL_DEPTH = 1.85;      // fundo da rede além da linha (centro da bola)
const GOAL_LINE_EXTRA = 0.22; // a bola conta como gol quando passa a linha por isto
const GOAL_HOLD = 3.0;        // comemoração (match_manager.goal_pause)
const KICKOFF_HOLD = 2.3;     // contagem 3-2-1 do reinício
const START_HOLD = 3.8;       // fade + contagem do começo da partida
const STEP = 1 / 60;

const FIELDS = { '1x1': [18, 10], '2x2': [21, 12], '3x3': [27, 15], '4x4': [30, 17] };

function create(fieldId) {
  const half = FIELDS[fieldId] || FIELDS['1x1'];
  return { half, x: 0, y: R, z: 0, vx: 0, vy: 0, vz: 0, hot: 0, last: -1, phase: 'kickoff', timer: START_HOLD, lastKick: {} };
}

function center(s) { s.x = 0; s.y = R; s.z = 0; s.vx = s.vy = s.vz = 0; s.hot = 0; }

function state(s) {
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return [r3(s.x), r3(s.y), r3(s.z), r3(s.vx), r3(s.vy), r3(s.vz)];
}

// discs: [{cid, x, z, vx, vz}]  (já extrapolados para agora). Devolve evento de gol ou null.
function step(s, dt, discs) {
  if (s.phase === 'kickoff') {
    s.timer -= dt;
    center(s);
    if (s.timer <= 0) { s.phase = 'play'; }
    return null;
  }
  const playing = s.phase === 'play';
  s.hot = Math.max(0, s.hot - dt);

  const k = Math.max(0, 1 - DAMP * dt);
  s.vx *= k; s.vz *= k;
  if (s.y > R + 1e-4 || s.vy > 0) {
    s.vy -= GRAVITY * dt;
    s.y += s.vy * dt;
    if (s.y <= R && s.vy <= 0) { s.y = R; s.vy = 0; }
  }
  s.x += s.vx * dt; s.z += s.vz * dt;

  if (playing && s.y < 0.6) {
    for (const d of discs) contact(s, d);
  }
  const ev = walls(s, playing);

  const sp = Math.hypot(s.vx, s.vz);
  if (sp > MAX_SPEED) { s.vx *= MAX_SPEED / sp; s.vz *= MAX_SPEED / sp; }

  if (s.phase === 'goal') {
    s.timer -= dt;
    if (s.timer <= 0) { center(s); s.phase = 'kickoff'; s.timer = KICKOFF_HOLD; }
  }
  return ev;
}

function contact(s, d) {
  let nx = s.x - d.x, nz = s.z - d.z;
  const dist = Math.hypot(nx, nz);
  const rr = R + DISC_R;
  if (dist >= rr) return;
  if (dist < 1e-4) { nx = 1; nz = 0; } else { nx /= dist; nz /= dist; }
  s.last = d.cid;
  s.x = d.x + nx * rr; s.z = d.z + nz * rr;      // empurra a bola para fora do disco
  const rvx = s.vx - d.vx, rvz = s.vz - d.vz;
  const vn = rvx * nx + rvz * nz;
  if (vn < 0) {
    const e = s.hot > 0 ? 0.6 : 0.15;            // bola viva quica; bola parada "cola" no pé
    s.vx -= (1 + e) * vn * nx;
    s.vz -= (1 + e) * vn * nz;
  }
  if (s.hot <= 0) {                               // sem chute: nunca sai mais rápida que o disco que a toca
    const cap = CONTACT_GAIN * Math.hypot(d.vx, d.vz) + CONTACT_ADD;
    const sp = Math.hypot(s.vx, s.vz);
    if (sp > cap) { s.vx *= cap / sp; s.vz *= cap / sp; }
  }
}

function walls(s, detectGoal) {
  const [hx, hz] = s.half;
  const bounce = s.hot > 0 ? WALL_BOUNCE_HOT : WALL_BOUNCE;
  const b = (v) => (Math.abs(v) < WALL_BOUNCE_MIN ? 0 : -v * bounce);
  // laterais
  if (s.z > hz - R) { s.z = hz - R; s.vz = b(s.vz); } else if (s.z < -hz + R) { s.z = -hz + R; s.vz = b(s.vz); }
  // fundos: abertos só na boca do gol
  const inMouth = Math.abs(s.z) <= GOAL_MOUTH;
  const lineX = hx - R;
  if (Math.abs(s.x) > lineX) {
    if (!inMouth && Math.abs(s.x) - R < hx + 0.6) {
      const sg = Math.sign(s.x);
      s.x = sg * lineX; s.vx = b(s.vx);
    } else if (inMouth) {
      // dentro da rede: paredes laterais e fundo
      if (Math.abs(s.z) > GOAL_MOUTH - 0.02) { s.z = Math.sign(s.z) * (GOAL_MOUTH - 0.02); s.vz = b(s.vz) * 0.5; }
      const back = hx + GOAL_DEPTH;
      if (Math.abs(s.x) > back) { s.x = Math.sign(s.x) * back; s.vx = -s.vx * 0.2; }
    }
  }
  if (detectGoal && inMouth && Math.abs(s.x) > hx + GOAL_LINE_EXTRA) {
    s.phase = 'goal'; s.timer = GOAL_HOLD;
    return { team: s.x > 0 ? 0 : 1, scorer: s.last };   // gol à direita (+x) é do time 0, à esquerda do time 1 (como goal.gd)
  }
  return null;
}

// Pedido de chute de um jogador. d = {cid, x, z, vx, vz}. Devolve true se valeu.
function kick(s, d, dx, dz, power, lift, now) {
  if (s.phase !== 'play') return false;
  if (s.lastKick[d.cid] && now - s.lastKick[d.cid] < 150) return false;
  if (s.y > 0.95) return false;
  const dist = Math.hypot(s.x - d.x, s.z - d.z);
  if (dist > KICK_REACH) return false;
  let len = Math.hypot(dx, dz);
  if (len < 1e-4) { dx = s.x - d.x; dz = s.z - d.z; len = Math.hypot(dx, dz); if (len < 1e-4) { dx = 1; dz = 0; len = 1; } }
  dx /= len; dz /= len;
  power = Math.max(0, Math.min(Number(power) || 0, 22));
  lift = Math.max(0, Math.min(Number(lift) || 0, 12));
  if (lift <= 0 && wallKick(s, dx, dz)) power *= WALL_KICK_BOOST;
  s.vx = dx * power + d.vx * 0.2;
  s.vz = dz * power + d.vz * 0.2;
  s.vy = lift;
  if (lift > 0) s.y = Math.max(s.y, R + 0.02);
  s.hot = HOT_TIME;
  s.last = d.cid;
  s.lastKick[d.cid] = now;
  return true;
}

function wallKick(s, dx, dz) {
  const [hx, hz] = s.half;
  if (Math.abs(s.z) > hz - R - WALL_KICK_REACH && Math.sign(s.z) * dz > 0.25) return true;
  if (Math.abs(s.x) > hx - R - WALL_KICK_REACH && Math.abs(s.z) > GOAL_MOUTH + R && Math.sign(s.x) * dx > 0.25) return true;
  return false;
}

// REF apertou BOLA: volta ao centro e fica parada até o reinício.
function reset(s) { center(s); s.phase = 'kickoff'; s.timer = 1.0; }

module.exports = { create, step, kick, reset, state, STEP, FIELDS, KICK_REACH };
