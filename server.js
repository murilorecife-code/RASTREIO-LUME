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

// ---- geocodificação do endereço (Nominatim/OpenStreetMap, gratuito) ----
async function geocodeAddress(enderecoTexto) {
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(enderecoTexto);
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'rastreio-gps-entrega-prototipo/1.0 (teste interno)' }
    });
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
async function calcularRota(origem, destino) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${origem.lng},${origem.lat};${destino.lng},${destino.lat}?overview=false`;
    const resp = await fetch(url);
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
  const p = pedidos[req.params.code];
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });

  const ultimaPos = p.motoboyPath[p.motoboyPath.length - 1] || null;
  let rota = null;
  if (ultimaPos && p.clientCoords && !p.delivered) {
    rota = await calcularRota(ultimaPos, p.clientCoords);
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
