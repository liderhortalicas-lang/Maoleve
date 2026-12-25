/* Mão Leve: servidor de salas.
   Cada sala é um objeto com até 4 jogadores. Ele só confere quem entra e repassa as mensagens de um para os outros. */
import { DurableObject } from 'cloudflare:workers';

const MAX = 4;                  // jogadores por sala
const LETRAS = 6000;            // tamanho máximo de uma mensagem
const POR_SEGUNDO = 45;         // mensagens por segundo de cada jogador
const ORIGENS = /^(https:\/\/jogo\.local|http:\/\/localhost(:\d+)?)$/;

export default {
  async fetch(pedido, env) {
    const u = new URL(pedido.url), m = u.pathname.match(/^\/sala\/(\d{5})$/);
    if (u.pathname === '/') return new Response('Mão Leve: servidor de salas no ar');
    if (u.pathname === '/saude') return saude(env);
    if (!m) return new Response('não existe', { status: 404 });
    if (pedido.headers.get('Upgrade') !== 'websocket') return new Response('só jogo', { status: 426 });
    if (!ORIGENS.test(pedido.headers.get('Origin') || '')) return new Response('só jogo', { status: 403 });
    return env.SALA.get(env.SALA.idFromName(m[1])).fetch(pedido);
  }
};

// confere a sala por dentro: dois jogadores de mentira entram e trocam uma mensagem
async function saude(env) {
  const s = env.SALA.get(env.SALA.idFromName('saude')), t0 = Date.now(), espera = async f => { for (let i = 0; i < 60 && !f(); i++) await new Promise(r => setTimeout(r, 25)); return f(); };
  const liga = async (n, c) => { const r = await s.fetch('https://x/sala/00000?v=0&n=' + n + '&k=' + n + c, { headers: { Upgrade: 'websocket' } }), w = r.webSocket, L = []; w.accept(); w.addEventListener('message', e => L.push(e.data)); return { w, L }; };
  const a = await liga('A', '&c=1'), b = await liga('B', '');
  const entrou = await espera(() => a.L.some(m => m.includes('entrou')) && b.L.some(m => m.includes('"oi"')));
  a.w.send('[1]'); b.w.send('[2]');
  const troca = await espera(() => b.L.includes('1[1]') && a.L.includes('2[2]'));
  a.w.close(); b.w.close();
  return Response.json({ entrou, troca, ms: Date.now() - t0, a: a.L, b: b.L });
}

export class Sala extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.conta = new Map();
    // o "estou aqui" é respondido sem acordar a sala
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('p', 'q'));
  }

  gente(menos) {
    const L = [];
    for (const w of this.ctx.getWebSockets()) {
      if (w === menos || w.readyState !== 1) continue;
      const a = w.deserializeAttachment();
      if (a && a.id) L.push([w, a]);
    }
    return L;
  }

  // o dono é quem está na sala há mais tempo
  dono(L) { let b = null; for (const [, a] of L) if (!b || a.t < b.t) b = a; return b ? b.id : 0; }

  async fetch(pedido) {
    const q = new URL(pedido.url).searchParams, par = new WebSocketPair(), [cli, ws] = Object.values(par);
    const nome = (q.get('n') || '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 14) || 'Jogador', v = (q.get('v') || '').slice(0, 8), chave = (q.get('k') || '').slice(0, 40), criar = q.get('c') === '1';
    const recusa = (t, x = {}) => { ws.accept(); ws.send('!' + JSON.stringify({ t, ...x })); ws.close(4000, t); return new Response(null, { status: 101, webSocket: cli }); };
    // quem caiu e voltou retoma o próprio lugar
    let L = this.gente();
    const eu = L.find(([, a]) => chave && a.k === chave);
    if (eu) { eu[0].serializeAttachment(null); try { eu[0].close(4001, 'voltou'); } catch { } L = L.filter(q => q !== eu); }
    if (criar && L.length) return recusa('ocupada');
    if (!criar && !eu && !L.length) return recusa('vazia');
    if (L.length >= MAX) return recusa('cheia');
    if (L.length && L[0][1].v !== v) return recusa('versao', { v: L[0][1].v });
    const usados = new Set(L.map(([, a]) => a.id));
    let id = eu ? eu[1].id : 1; while (usados.has(id)) id++;
    const a = { id, n: nome, v, k: chave, t: eu ? eu[1].t : Date.now() };
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment(a);
    ws.send('!' + JSON.stringify({ t: 'oi', id, J: L.map(([, b]) => ({ id: b.id, n: b.n })), dono: this.dono([...L, [ws, a]]) }));
    const av = '!' + JSON.stringify({ t: 'entrou', id, n: nome, volta: eu ? 1 : 0, dono: this.dono([...L, [ws, a]]) });
    for (const [w] of L) try { w.send(av); } catch { }
    return new Response(null, { status: 101, webSocket: cli });
  }

  webSocketMessage(ws, m) {
    if (typeof m !== 'string' || m.length > LETRAS) return;
    const a = ws.deserializeAttachment(); if (!a || !a.id) return;
    const s = Math.floor(Date.now() / 1000), c = this.conta.get(a.id);
    if (!c || c.s !== s) this.conta.set(a.id, { s, n: 1 }); else if (++c.n > POR_SEGUNDO) return;
    // ">2|..." vai só para o jogador 2; o resto vai para todos os outros
    let para = 0; if (m[0] === '>') { para = +m[1]; m = m.slice(3); }
    const t = a.id + m;
    for (const [w, b] of this.gente(ws)) if (!para || b.id === para) try { w.send(t); } catch { }
  }

  saiu(ws) {
    const a = ws.deserializeAttachment(); if (!a || !a.id) return;
    ws.serializeAttachment(null);
    const L = this.gente(ws), t = '!' + JSON.stringify({ t: 'saiu', id: a.id, dono: this.dono(L) });
    for (const [w] of L) try { w.send(t); } catch { }
  }
  webSocketClose(ws, codigo) { this.saiu(ws); try { ws.close(codigo === 1005 || codigo === 1006 ? 1000 : codigo); } catch { } }
  webSocketError(ws) { this.saiu(ws); }
}
