const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const srv = http.createServer(app);
const io = new Server(srv);

app.use(express.static('public'));

// ─── Game constants ──────────────────────────────────────────────────────────
const CARDS = ['Duke','Assassin','Captain','Ambassador','Contessa'];
const ACTS = {
  income:     { name:'Income',      cost:0, chal:false, block:false, tgt:false },
  foreignAid: { name:'Foreign Aid', cost:0, chal:false, block:true,  tgt:false, blockedBy:['Duke'] },
  coup:       { name:'Coup',        cost:7, chal:false, block:false, tgt:true  },
  tax:        { name:'Tax',         cost:0, chal:true,  block:false, tgt:false, card:'Duke' },
  assassinate:{ name:'Assassinate', cost:3, chal:true,  block:true,  tgt:true,  card:'Assassin',  blockedBy:['Contessa'] },
  steal:      { name:'Steal',       cost:0, chal:true,  block:true,  tgt:true,  card:'Captain',   blockedBy:['Captain','Ambassador'] },
  exchange:   { name:'Exchange',    cost:0, chal:true,  block:false, tgt:false, card:'Ambassador' }
};

const rooms = {};

// ─── Utilities ───────────────────────────────────────────────────────────────
function genCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({length:4},()=>c[Math.floor(Math.random()*c.length)]).join(''); }
  while (rooms[code]);
  return code;
}

function makeDeck() {
  const d = [];
  CARDS.forEach(t => { for(let i=0;i<3;i++) d.push(t); });
  return shuffle(d);
}

function shuffle(a) {
  const r = [...a];
  for(let i=r.length-1;i>0;i--) {
    const j = Math.floor(Math.random()*(i+1));
    [r[i],r[j]] = [r[j],r[i]];
  }
  return r;
}

function alive(room)       { return room.players.filter(p=>!p.elim); }
function influence(p)      { return p.cards.filter(c=>!c.rev); }
function hasCard(p, type)  { return p.cards.some(c=>c.type===type && !c.rev); }

function addLog(room, msg, type='info') {
  room.log.push({ msg, type, id: room.logId++ });
  if (room.log.length > 200) room.log.shift();
}

function sanitizePending(p) {
  if (!p) return {};
  const clean = { ...p };
  delete clean.challengeResolver;
  delete clean.blockResolver;
  delete clean.chalBlockResolver;
  delete clean.exchangeResolver;
  delete clean.loseCb;
  if (clean.expectedChalResponders instanceof Set) clean.expectedChalResponders = [...clean.expectedChalResponders];
  if (clean.passedChal instanceof Set) clean.passedChal = [...clean.passedChal];
  if (clean.passedBlock instanceof Set) clean.passedBlock = [...clean.passedBlock];
  return clean;
}

function broadcast(room) {
  room.players.forEach((p, myIdx) => {
    if (!p.socketId) return;
    io.to(p.socketId).emit('state', {
      myIdx,
      players: room.players.map((q, i) => ({
        name: q.name,
        coins: q.coins,
        elim: q.elim,
        connected: !!q.socketId,
        cards: q.cards.map(c => ({
          type: (i === myIdx || c.rev) ? c.type : null,
          rev: c.rev
        }))
      })),
      deckSize: room.deck.length,
      turn: room.turn,
      phase: room.phase,
      pending: sanitizePending(room.pending),
      log: room.log,
      started: room.started
    });
  });
}

function checkElim(room, idx) {
  const p = room.players[idx];
  if (!p.elim && p.cards.every(c=>c.rev)) {
    p.elim = true;
    addLog(room, `${p.name} has been eliminated from the court!`, 'challenge');
  }
}

// ─── Core game flow ───────────────────────────────────────────────────────────
async function processAction(room, actorIdx, key, targetIdx) {
  const actor = room.players[actorIdx];
  const def   = ACTS[key];
  const target = (targetIdx !== null && targetIdx !== undefined) ? room.players[targetIdx] : null;

  addLog(room, `${actor.name}: ${def.name}${target ? ' → ' + target.name : ''}`, 'action');
  actor.coins -= def.cost;

  // ── Challenge phase ──────────────────────────────────────────────────────
  if (def.chal) {
    const nonActors = room.players.map((_,i)=>i).filter(i => i !== actorIdx && !room.players[i].elim);

    const chalResult = await new Promise(res => {
      room.pending.challengeResolver = res;
      room.pending.expectedChalResponders = new Set(nonActors);
      room.pending.passedChal = new Set();
      room.pending.actorIdx   = actorIdx;
      room.pending.actionKey  = key;
      room.pending.targetIdx  = targetIdx;
      room.phase = 'challenge_action';
      addLog(room, `Others may challenge ${actor.name}'s ${def.name}.`, 'info');
      broadcast(room);
    });

    if (chalResult.challenged) {
      const ch = room.players[chalResult.challengerIdx];
      addLog(room, `${ch.name} CHALLENGES ${actor.name}'s ${def.name}!`, 'challenge');

      if (hasCard(actor, def.card)) {
        addLog(room, `${actor.name} proves ${def.card} — challenge fails! ${ch.name} loses influence.`, 'result');
        const ci = actor.cards.findIndex(c=>c.type===def.card&&!c.rev);
        room.deck.push(actor.cards[ci].type);
        room.deck = shuffle(room.deck);
        actor.cards[ci].type = room.deck.pop();
        await doLoseInfluence(room, chalResult.challengerIdx);
      } else {
        addLog(room, `${actor.name} was bluffing ${def.card} — challenge succeeds!`, 'result');
        actor.coins += def.cost;
        await doLoseInfluence(room, actorIdx);
        nextTurn(room); return;
      }
    }
  }

  // ── Block phase ──────────────────────────────────────────────────────────
  if (def.block) {
    const potBlockers = key === 'foreignAid'
      ? room.players.map((_,i)=>i).filter(i => i !== actorIdx && !room.players[i].elim)
      : (targetIdx !== null && targetIdx !== undefined ? [targetIdx] : []);

    if (potBlockers.length) {
      const blockResult = await new Promise(res => {
        room.pending.blockResolver = res;
        room.pending.potBlockers   = potBlockers;
        room.pending.passedBlock   = new Set();
        room.pending.blockedBy     = def.blockedBy;
        room.phase = 'await_block';
        addLog(room, `${target ? target.name : 'Anyone'} may block with ${def.blockedBy?.join(' or ')}.`, 'info');
        broadcast(room);
      });

      if (blockResult.blocked) {
        const blocker = room.players[blockResult.blockerIdx];
        addLog(room, `${blocker.name} blocks with ${blockResult.card}!`, 'challenge');

        const chalBlock = await new Promise(res => {
          room.pending.chalBlockResolver = res;
          room.pending.awaitChalBlock    = actorIdx;
          room.pending.blockIdx          = blockResult.blockerIdx;
          room.pending.blCard            = blockResult.card;
          room.phase = 'challenge_block';
          broadcast(room);
        });

        if (chalBlock === 'challenge') {
          if (hasCard(blocker, blockResult.card)) {
            addLog(room, `${blocker.name} proves ${blockResult.card} — block stands! ${actor.name} loses influence.`, 'result');
            const ci = blocker.cards.findIndex(c=>c.type===blockResult.card&&!c.rev);
            room.deck.push(blocker.cards[ci].type);
            room.deck = shuffle(room.deck);
            blocker.cards[ci].type = room.deck.pop();
            actor.coins += def.cost;
            await doLoseInfluence(room, actorIdx);
            nextTurn(room); return;
          } else {
            addLog(room, `${blocker.name} was bluffing — block fails! Action proceeds.`, 'result');
            await doLoseInfluence(room, blockResult.blockerIdx);
          }
        } else {
          addLog(room, `${actor.name} accepts the block.`, 'info');
          actor.coins += def.cost;
          nextTurn(room); return;
        }
      }
    }
  }

  // ── Apply ────────────────────────────────────────────────────────────────
  await applyAction(room, actorIdx, key, targetIdx);
  nextTurn(room);
}

function doLoseInfluence(room, pIdx) {
  return new Promise(res => {
    const p = room.players[pIdx];
    const active = influence(p);
    if (active.length === 0) { res(); return; }

    if (active.length === 1) {
      p.cards.find(c=>c.type===active[0].type&&!c.rev).rev = true;
      addLog(room, `${p.name} reveals ${active[0].type} and loses influence!`, 'challenge');
      checkElim(room, pIdx);
      broadcast(room);
      res();
    } else {
      room.phase = 'lose_influence';
      room.pending.loseTarget = pIdx;
      room.pending.loseCb = res;
      addLog(room, `${p.name} must choose a card to reveal.`, 'info');
      broadcast(room);
    }
  });
}

async function applyAction(room, actorIdx, key, targetIdx) {
  const actor  = room.players[actorIdx];
  const target = (targetIdx !== null && targetIdx !== undefined) ? room.players[targetIdx] : null;

  switch(key) {
    case 'income':
      actor.coins++;
      addLog(room, `${actor.name} takes Income (+1 coin).`, 'result'); break;
    case 'foreignAid':
      actor.coins += 2;
      addLog(room, `${actor.name} takes Foreign Aid (+2 coins).`, 'result'); break;
    case 'coup':
      addLog(room, `${actor.name} stages a Coup against ${target.name}!`, 'action');
      await doLoseInfluence(room, targetIdx); break;
    case 'tax':
      actor.coins += 3;
      addLog(room, `${actor.name} collects Tax (+3 coins).`, 'result'); break;
    case 'assassinate':
      addLog(room, `${actor.name} assassinates ${target.name}!`, 'action');
      await doLoseInfluence(room, targetIdx); break;
    case 'steal': {
      const s = Math.min(2, target.coins);
      target.coins -= s; actor.coins += s;
      addLog(room, `${actor.name} steals ${s} coin(s) from ${target.name}.`, 'result'); break;
    }
    case 'exchange': await doExchange(room, actorIdx); break;
  }
  broadcast(room);
}

async function doExchange(room, actorIdx) {
  const actor  = room.players[actorIdx];
  const active = influence(actor);
  const drawn  = [];
  if (room.deck.length > 0) drawn.push(room.deck.pop());
  if (room.deck.length > 0) drawn.push(room.deck.pop());
  const pool    = [...active.map(c=>c.type), ...drawn];
  const numKeep = active.length;

  addLog(room, `${actor.name} draws from the Court Deck.`, 'info');

  await new Promise(res => {
    room.phase = 'exchange';
    room.pending.exchangeTarget  = actorIdx;
    room.pending.exchangePool    = pool;
    room.pending.exchangeKeep    = numKeep;
    room.pending.exchangeResolver = res;
    broadcast(room);
  });
}

function nextTurn(room) {
  const a = alive(room);
  if (a.length === 1) {
    room.phase   = 'game_over';
    room.pending = { winner: a[0].idx };
    addLog(room, `${a[0].name} has seized control of the court!`, 'result');
    broadcast(room); return;
  }
  do { room.turn = (room.turn + 1) % room.players.length; }
  while (room.players[room.turn].elim);

  room.phase   = 'action';
  room.pending = {};
  addLog(room, `${room.players[room.turn].name}'s turn.`, 'info');
  broadcast(room);
}

// ─── Socket.io connection handling ───────────────────────────────────────────
io.on('connection', socket => {

  socket.on('create-room', ({ name }) => {
    const code   = genCode();
    const player = { socketId:socket.id, name, coins:2, cards:[], elim:false, idx:0 };
    rooms[code]  = { code, players:[player], deck:[], turn:0, phase:'waiting', pending:{}, log:[], logId:0, started:false };
    socket.join(code);
    socket.roomCode  = code;
    socket.playerIdx = 0;
    socket.emit('room-created', { code });
    broadcast(rooms[code]);
  });

  socket.on('join-room', ({ code, name }) => {
    code = (code||'').toUpperCase().trim();
    const room = rooms[code];
    if (!room)           { socket.emit('error-msg', 'Room not found.'); return; }
    if (room.started)    { socket.emit('error-msg', 'Game already started.'); return; }
    if (room.players.length >= 6) { socket.emit('error-msg', 'Room is full (max 6).'); return; }
    const idx = room.players.length;
    room.players.push({ socketId:socket.id, name, coins:2, cards:[], elim:false, idx });
    socket.join(code);
    socket.roomCode  = code;
    socket.playerIdx = idx;
    socket.emit('room-joined', { code });
    broadcast(room);
  });

  socket.on('start-game', () => {
    const room = rooms[socket.roomCode];
    if (!room || socket.playerIdx !== 0 || room.started) return;
    if (room.players.length < 2) { socket.emit('error-msg', 'Need at least 2 players.'); return; }
    room.deck    = makeDeck();
    room.started = true;
    room.phase   = 'action';
    room.turn    = 0;
    room.log     = [];
    room.logId   = 0;
    room.pending = {};
    room.players.forEach(p => {
      p.coins = 2; p.elim = false;
      p.cards = [{ type:room.deck.pop(), rev:false }, { type:room.deck.pop(), rev:false }];
    });
    addLog(room, 'The court assembles. The game begins!', 'info');
    addLog(room, `${room.players[0].name}'s turn.`, 'info');
    broadcast(room);
  });

  socket.on('action', ({ key, targetIdx }) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.phase !== 'action') return;
    if (socket.playerIdx !== room.turn) return;
    const actor = room.players[socket.playerIdx];
    const def   = ACTS[key];
    if (!def || actor.coins < def.cost) return;
    if (actor.coins >= 10 && key !== 'coup') return;
    processAction(room, socket.playerIdx, key, targetIdx ?? null)
      .catch(e => console.error('Action error:', e));
  });

  socket.on('respond-challenge', ({ decision }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'challenge_action') return;
    const pIdx = socket.playerIdx;
    if (!room.pending.expectedChalResponders?.has(pIdx)) return;
    if (room.pending.passedChal?.has(pIdx)) return;

    if (decision === 'challenge') {
      const res = room.pending.challengeResolver;
      room.pending.challengeResolver = null;
      if (res) res({ challenged:true, challengerIdx:pIdx });
    } else {
      room.pending.passedChal.add(pIdx);
      if (room.pending.passedChal.size >= room.pending.expectedChalResponders.size) {
        const res = room.pending.challengeResolver;
        room.pending.challengeResolver = null;
        if (res) res({ challenged:false });
      }
    }
  });

  socket.on('respond-block', ({ decision, card }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'await_block') return;
    const pIdx = socket.playerIdx;
    if (!room.pending.potBlockers?.includes(pIdx)) return;
    if (room.pending.passedBlock?.has(pIdx)) return;

    if (decision === 'block') {
      const res = room.pending.blockResolver;
      room.pending.blockResolver = null;
      if (res) res({ blocked:true, blockerIdx:pIdx, card });
    } else {
      room.pending.passedBlock.add(pIdx);
      if (room.pending.passedBlock.size >= room.pending.potBlockers.length) {
        const res = room.pending.blockResolver;
        room.pending.blockResolver = null;
        if (res) res({ blocked:false });
      }
    }
  });

  socket.on('respond-challenge-block', ({ decision }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'challenge_block') return;
    if (socket.playerIdx !== room.pending.awaitChalBlock) return;
    const res = room.pending.chalBlockResolver;
    room.pending.chalBlockResolver = null;
    if (res) res(decision);
  });

  socket.on('lose-influence', ({ cardType }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'lose_influence') return;
    if (socket.playerIdx !== room.pending.loseTarget) return;
    const p = room.players[socket.playerIdx];
    const c = p.cards.find(x=>x.type===cardType&&!x.rev);
    if (!c) return;
    c.rev = true;
    addLog(room, `${p.name} reveals ${cardType} and loses influence!`, 'challenge');
    checkElim(room, socket.playerIdx);
    broadcast(room);
    const cb = room.pending.loseCb;
    room.pending.loseCb = null;
    if (cb) cb();
  });

  socket.on('exchange-cards', ({ selected }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'exchange') return;
    if (socket.playerIdx !== room.pending.exchangeTarget) return;
    const actor   = room.players[socket.playerIdx];
    const pool    = room.pending.exchangePool;
    const kept    = selected.map(i=>pool[i]);
    const returned = pool.filter((_,i)=>!selected.includes(i));
    let ki = 0;
    for (const c of actor.cards) { if (!c.rev && ki<kept.length) c.type = kept[ki++]; }
    returned.forEach(t=>room.deck.push(t));
    room.deck = shuffle(room.deck);
    addLog(room, `${actor.name} completes the exchange.`, 'result');
    broadcast(room);
    const res = room.pending.exchangeResolver;
    room.pending.exchangeResolver = null;
    if (res) res();
  });

  socket.on('play-again', () => {
    const room = rooms[socket.roomCode];
    if (!room || socket.playerIdx !== 0) return;
    room.deck    = makeDeck();
    room.started = true;
    room.phase   = 'action';
    room.turn    = 0;
    room.log     = [];
    room.logId   = 0;
    room.pending = {};
    room.players.forEach(p => {
      p.coins = 2; p.elim = false;
      p.cards = [{ type:room.deck.pop(), rev:false }, { type:room.deck.pop(), rev:false }];
    });
    addLog(room, 'A new game begins!', 'info');
    addLog(room, `${room.players[0].name}'s turn.`, 'info');
    broadcast(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.roomCode];
    if (!room) return;
    const p = room.players[socket.playerIdx];
    if (p) {
      p.socketId = null;
      addLog(room, `${p.name} disconnected.`, 'info');
      broadcast(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
srv.listen(PORT, () => console.log(`Coup server running on port ${PORT}`));
