// Servidor de rastreio de entrega em tempo real (protótipo de teste)
// Guarda os pedidos e motoboys em memória (reinicia zerado se o servidor reiniciar).
// Endpoints:
//   POST /api/motoboys                    -> cadastra um motoboy parceiro
//   GET  /api/motoboys                    -> lista motoboys parceiros
//   POST /api/pedidos                     -> cadastra um pedido (fica "pendente", na fila)
//   GET  /api/pedidos?status=em_rota|entregue -> lista pedidos (painel da loja). em_rota traz pendente + em_rota juntos
//   POST /api/pedidos/:code/iniciar       -> motoboy aperta o "play": envia o link e começa o GPS
//   POST /api/pedidos/:code/localizacao   -> motoboy envia sua posição GPS
//   GET  /api/pedidos/:code               -> cliente consulta status/posição/ETA
//   POST /api/pedidos/:code/entregar      -> marca pedido como entregue
//   GET  /api/relatorio                   -> totais de faturamento (hoje/semana/mês)

const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// ---- "banco de dados" em memória ----
const pedidos = {}; // code -> { ...dados, motoboyPath: [], clientCoords, delivered }
const motoboys = {}; // id -> { id, nome, telefone, placa, criadoEm }

// formas de pagamento em que o motoboy recebe o dinheiro/cartão na hora da entrega:
// pra essas, exigimos confirmação de "recebi o valor" antes de fechar o pedido.
const FORMAS_COBRADAS_NA_ENTREGA = ['Cartão na entrega', 'Dinheiro na entrega'];

function gerarIdMotoboy() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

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

// ---- motoboy parceiro: cadastrar ----
app.post('/api/motoboys', (req, res) => {
  const { nome, telefone, placa } = req.body || {};
  if (!nome || !telefone) {
    return res.status(400).json({ erro: 'Preencha nome e WhatsApp do motoboy.' });
  }
  const id = gerarIdMotoboy();
  motoboys[id] = { id, nome, telefone, placa: placa || '', criadoEm: Date.now() };
  res.json(motoboys[id]);
});

// ---- motoboy parceiro: listar ----
app.get('/api/motoboys', (req, res) => {
  res.json(Object.values(motoboys).sort((a, b) => a.nome.localeCompare(b.nome)));
});

// ---- criar pedido ----
app.post('/api/pedidos', async (req, res) => {
  const {
    pedido, nome, telefone, rua, numero, bairro, cidade, complemento, referencia,
    motoboyId, valorEntrega, formaPagamento
  } = req.body || {};
  if (!pedido || !nome || !telefone || !rua || !numero || !bairro) {
    return res.status(400).json({ erro: 'Faltam campos obrigatórios (pedido, nome, telefone, rua, número, bairro).' });
  }
  const code = String(pedido).trim();
  const enderecoTexto = [rua, numero, bairro, cidade].filter(Boolean).join(', ');
  const motoboy = motoboyId ? motoboys[motoboyId] : null;

  pedidos[code] = {
    code, nome, telefone, rua, numero, bairro, cidade, complemento, referencia,
    enderecoTexto,
    motoboyId: motoboy ? motoboy.id : null,
    motoboyNome: motoboy ? motoboy.nome : null,
    valorEntrega: valorEntrega != null && valorEntrega !== '' ? Number(valorEntrega) : null,
    formaPagamento: formaPagamento || null,
    clientCoords: null,
    motoboyPath: [],
    status: 'pendente', // pendente -> em_rota (play apertado) -> entregue
    delivered: false,
    createdAt: Date.now(),
    iniciadoEm: null,
    deliveredAt: null,
    valorRecebido: null, // true quando o motoboy confirma que recebeu (cartão/dinheiro na entrega)
    obs: null // observação livre do motoboy (ex: deixado na portaria)
  };

  // geocodifica em segundo plano (não trava a resposta pro motoboy)
  geocodeAddress(enderecoTexto + ', Brasil').then(coords => {
    if (pedidos[code]) pedidos[code].clientCoords = coords;
  });

  res.json({ code, enderecoTexto });
});

// ---- motoboy aperta o "play": começa a entrega de fato ----
app.post('/api/pedidos/:code/iniciar', (req, res) => {
  const p = pedidos[req.params.code];
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  if (p.status === 'entregue') return res.status(400).json({ erro: 'Este pedido já foi entregue.' });
  p.status = 'em_rota';
  p.iniciadoEm = Date.now();
  res.json({ ok: true });
});

// ---- listar pedidos (painel da loja: em rota ou histórico) ----
app.get('/api/pedidos', (req, res) => {
  const { status } = req.query;
  let lista = Object.values(pedidos);
  // "em_rota" aqui junta pendente + em_rota: é tudo que ainda não foi entregue,
  // pra aparecer empilhado na mesma aba (com o play pra quem ainda não começou).
  if (status === 'em_rota') lista = lista.filter(p => p.status !== 'entregue');
  else if (status === 'entregue') lista = lista.filter(p => p.status === 'entregue');

  lista = lista
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(p => ({
      code: p.code,
      nome: p.nome,
      telefone: p.telefone,
      enderecoTexto: p.enderecoTexto,
      motoboyNome: p.motoboyNome,
      valorEntrega: p.valorEntrega,
      formaPagamento: p.formaPagamento,
      status: p.status,
      delivered: p.delivered,
      createdAt: p.createdAt,
      iniciadoEm: p.iniciadoEm,
      deliveredAt: p.deliveredAt,
      valorRecebido: p.valorRecebido,
      obs: p.obs,
      ultimaAtualizacao: p.motoboyPath.length ? p.motoboyPath[p.motoboyPath.length - 1].ts : null
    }));

  res.json(lista);
});

// ---- relatório de valores (faturamento) ----
// Sem parâmetros: totais rápidos de hoje/7 dias/mês (cartões fixos) + o
// detalhamento do dia de hoje. Com ?de=YYYY-MM-DD&ate=YYYY-MM-DD: o mesmo
// detalhamento, mas calculado só dentro desse período escolhido pela loja.
function paraDataLocal(d) {
  // formata como YYYY-MM-DD usando o horário LOCAL (toISOString força UTC e
  // pode "pular" pro dia seguinte/anterior dependendo do fuso do servidor).
  const ano = d.getFullYear();
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const dia = String(d.getDate()).padStart(2, '0');
  return `${ano}-${mes}-${dia}`;
}

app.get('/api/relatorio', (req, res) => {
  const umDia = 24 * 60 * 60 * 1000;
  const inicioHoje = new Date(); inicioHoje.setHours(0, 0, 0, 0);
  const fimHoje = new Date(); fimHoje.setHours(23, 59, 59, 999);
  const inicioSemana = inicioHoje.getTime() - 6 * umDia;
  const inicioMes = new Date(); inicioMes.setDate(1); inicioMes.setHours(0, 0, 0, 0);

  const entregues = Object.values(pedidos).filter(p => p.status === 'entregue' && p.deliveredAt);

  function somaDesde(desdeMs) {
    return entregues
      .filter(p => p.deliveredAt >= desdeMs)
      .reduce((soma, p) => soma + (p.valorEntrega || 0), 0);
  }

  // período pedido pela loja (ou hoje, por padrão)
  let inicioPeriodo = inicioHoje;
  let fimPeriodo = fimHoje;
  if (req.query.de) {
    const d = new Date(req.query.de + 'T00:00:00');
    if (!isNaN(d.getTime())) inicioPeriodo = d;
  }
  if (req.query.ate) {
    const d = new Date(req.query.ate + 'T23:59:59.999');
    if (!isNaN(d.getTime())) fimPeriodo = d;
  }

  const noPeriodo = entregues.filter(p =>
    p.deliveredAt >= inicioPeriodo.getTime() && p.deliveredAt <= fimPeriodo.getTime()
  );

  const porMotoboy = {};
  const porFormaPagamento = {};
  noPeriodo.forEach(p => {
    const chaveMoto = p.motoboyNome || 'Sem motoboy';
    porMotoboy[chaveMoto] = (porMotoboy[chaveMoto] || 0) + (p.valorEntrega || 0);
    const chavePag = p.formaPagamento || 'Não informado';
    porFormaPagamento[chavePag] = (porFormaPagamento[chavePag] || 0) + (p.valorEntrega || 0);
  });

  res.json({
    hoje: somaDesde(inicioHoje.getTime()),
    semana: somaDesde(inicioSemana),
    mes: somaDesde(inicioMes.getTime()),
    periodo: {
      de: paraDataLocal(inicioPeriodo),
      ate: paraDataLocal(fimPeriodo),
      total: noPeriodo.reduce((s, p) => s + (p.valorEntrega || 0), 0),
      quantidade: noPeriodo.length,
      porMotoboy,
      porFormaPagamento
    }
  });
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
// Se a forma de pagamento é cobrada na hora (cartão/dinheiro), exige que o
// motoboy tenha confirmado "recebi o valor" (valorRecebido:true) antes de
// aceitar a finalização — evita esquecer de cobrar. obs é uma observação
// livre e opcional (ex: "deixado na portaria com o zelador").
app.post('/api/pedidos/:code/entregar', (req, res) => {
  const p = pedidos[req.params.code];
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  const { valorRecebido, obs } = req.body || {};
  if (FORMAS_COBRADAS_NA_ENTREGA.includes(p.formaPagamento) && valorRecebido !== true) {
    return res.status(400).json({ erro: 'Confirme que recebeu o valor da entrega antes de finalizar.' });
  }
  p.status = 'entregue';
  p.delivered = true;
  p.deliveredAt = Date.now();
  p.valorRecebido = FORMAS_COBRADAS_NA_ENTREGA.includes(p.formaPagamento) ? true : null;
  p.obs = obs ? String(obs).trim().slice(0, 300) : null;
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log('Servidor de rastreio rodando na porta ' + PORT);
});
