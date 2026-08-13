// Servidor de rastreio de entrega em tempo real (protótipo de teste)
// Guarda os pedidos em memória (reinicia zerado se o servidor reiniciar).
// Endpoints:
//   POST /api/pedidos                     -> cria um pedido, tenta geocodificar o endereço
//   POST /api/pedidos/:code/localizacao   -> motoboy envia sua posição GPS
//   GET  /api/pedidos/:code               -> cliente consulta status/posição/ETA
//   POST /api/pedidos/:code/entregar      -> marca pedido como entregue

const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// ---- "banco de dados" em memória ----
const pedidos = {}; // code -> { ...dados, motoboyPath: [], clientCoords, delivered }

// util: fetch com timeout, pra nunca deixar uma chamada externa travar nossa resposta
async function fetchComTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- geocodificação do endereço (Nominatim/OpenStreetMap, gratuito) ----
async function geocodeAddress(enderecoTexto) {
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(enderecoTexto);
    const resp = await fetchComTimeout(url, {
      headers: { 'User-Agent': 'rastreio-gps-entrega-prototipo/1.0 (teste interno)' }
    }, 6000);
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || !data[0]) return null;
    return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
  } catch (e) {
    console.error('Falha ao geocodificar endereço:', e.message);
    return null;
  }
}

// ---- distância/duração real via OSRM (roteamento gratuito, sem chave) ----
// Cacheado por pedido por alguns segundos: a tela da cliente consulta a cada poucos
// segundos, e chamar o serviço externo a cada consulta é lento e pode ser bloqueado
// por limite de uso. Ver uso do cache em rotaCache mais abaixo.
async function calcularRota(origem, destino) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${origem.lng},${origem.lat};${destino.lng},${destino.lat}?overview=false`;
    const resp = await fetchComTimeout(url, {}, 6000);
    if (!resp.ok) return null;
    const data = await resp.json();
    const rota = data && data.routes && data.routes[0];
    if (!rota) return null;
    return { distanciaMetros: rota.distance, duracaoSegundos: rota.duration };
  } catch (e) {
    console.error('Falha ao calcular rota:', e.message);
    return null;
  }
}

const rotaCache = {}; // code -> { rota, calculadoEm, ultimaPosUsada }
const ROTA_CACHE_MS = 12000; // recalcula no máximo a cada 12s por pedido

async function calcularRotaComCache(code, origem, destino) {
  const cache = rotaCache[code];
  const mesmaPos = cache && cache.ultimaPosUsada &&
    cache.ultimaPosUsada.lat === origem.lat && cache.ultimaPosUsada.lng === origem.lng;
  if (cache && (mesmaPos || Date.now() - cache.calculadoEm < ROTA_CACHE_MS)) {
    return cache.rota;
  }
  const rota = await calcularRota(origem, destino);
  rotaCache[code] = { rota, calculadoEm: Date.now(), ultimaPosUsada: origem };
  return rota;
}

function addressLine(p) {
  let linha = p.rua ? p.rua + (p.numero ? ', ' + p.numero : '') : '';
  if (p.bairro) linha += (linha ? ' - ' : '') + p.bairro;
  if (p.cidade) linha += (linha ? ', ' : '') + p.cidade;
  return linha;
}

// ---- criar pedido ----
app.post('/api/pedidos', async (req, res) => {
  const { pedido, nome, telefone, rua, numero, bairro, cidade, complemento, referencia } = req.body || {};
  if (!pedido || !nome || !telefone || !rua || !numero || !bairro) {
    return res.status(400).json({ erro: 'Faltam campos obrigatórios (pedido, nome, telefone, rua, número, bairro).' });
  }
  const code = String(pedido).trim();
  const enderecoTexto = [rua, numero, bairro, cidade].filter(Boolean).join(', ');

  pedidos[code] = {
    code, nome, telefone, rua, numero, bairro, cidade, complemento, referencia,
    enderecoTexto,
    clientCoords: null,
    motoboyPath: [],
    delivered: false,
    createdAt: Date.now()
  };

  // geocodifica em segundo plano (não trava a resposta pro motoboy)
  geocodeAddress(enderecoTexto + ', Brasil').then(coords => {
    if (pedidos[code]) pedidos[code].clientCoords = coords;
  });

  res.json({ code, enderecoTexto });
});

// ---- motoboy envia localização ----
app.post('/api/pedidos/:code/localizacao', (req, res) => {
  const p = pedidos[req.params.code];
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  const { lat, lng, accuracy } = req.body || {};
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ erro: 'lat/lng inválidos.' });
  }
  const ponto = { lat, lng, accuracy: accuracy || null, ts: Date.now() };
  p.motoboyPath.push(ponto);
  if (p.motoboyPath.length > 300) p.motoboyPath.shift(); // limita histórico
  res.json({ ok: true });
});

// ---- cliente consulta status ----
app.get('/api/pedidos/:code', async (req, res) => {
  try {
    const p = pedidos[req.params.code];
    if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });

    const ultimaPos = p.motoboyPath[p.motoboyPath.length - 1] || null;
    let rota = null;
    if (ultimaPos && p.clientCoords && !p.delivered) {
      rota = await calcularRotaComCache(p.code, ultimaPos, p.clientCoords);
    }

    res.json({
      code: p.code,
      nome: p.nome,
      enderecoTexto: p.enderecoTexto,
      complemento: p.complemento,
      referencia: p.referencia,
      delivered: p.delivered,
      clientCoords: p.clientCoords,
      ultimaPos,
      trilha: p.motoboyPath.slice(-100),
      rota // { distanciaMetros, duracaoSegundos } ou null
    });
  } catch (e) {
    // nunca deixa a consulta da cliente travar sem resposta por causa de um
    // serviço externo de mapa/rota lento ou fora do ar
    console.error('Erro ao montar status do pedido:', e.message);
    res.status(200).json({
      code: req.params.code,
      erroParcial: 'Não foi possível calcular a rota agora, tentando novamente.',
      delivered: false,
      clientCoords: null,
      ultimaPos: null,
      trilha: [],
      rota: null
    });
  }
});

// ---- marcar como entregue ----
app.post('/api/pedidos/:code/entregar', (req, res) => {
  const p = pedidos[req.params.code];
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  p.delivered = true;
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log('Servidor de rastreio rodando na porta ' + PORT);
});
