# Rastreio de Entrega — GPS real (protótipo de teste)

Sistema simples com três partes:

- **server.js** — servidor que recebe a localização do motoboy e responde às consultas da cliente. Guarda os dados na memória (zera se reiniciar — é só para teste).
- **public/motoboy.html** — página que o motoboy abre no celular. Pede permissão de GPS e envia a localização em tempo real.
- **public/cliente.html** — página que a cliente recebe pelo link no WhatsApp. Mostra a posição do motoboy num mapa, com distância e tempo estimado calculados de verdade (via OpenStreetMap/OSRM, gratuitos).

## Por que não dá pra só abrir os arquivos no navegador?

Celular só libera GPS para páginas em **HTTPS** (ou `localhost`). Por isso este projeto precisa estar rodando num servidor com endereço `https://...` para o teste funcionar no celular do motoboy. A forma mais simples e gratuita de conseguir isso é o **Render**.

## Como colocar no ar (grátis, ~10 minutos, sem instalar nada no computador)

1. **Crie uma conta gratuita no GitHub** (https://github.com), se ainda não tiver.
2. No GitHub, clique em **"New repository"**, dê um nome (ex: `rastreio-entrega`) e crie.
3. Dentro do repositório, clique em **"Add file" → "Upload files"** e arraste todos os arquivos desta pasta (`server.js`, `package.json`, `README.md` e a pasta `public` inteira). Confirme o upload.
4. Crie uma conta gratuita no **Render** (https://render.com) — dá para entrar direto com o GitHub.
5. No Render, clique em **"New +" → "Web Service"** e escolha o repositório que você acabou de criar.
6. Deixe as configurações padrão (Render detecta o Node.js sozinho). Em **Build Command** confirme `npm install` e em **Start Command** confirme `npm start` (ou `node server.js`).
7. Escolha o plano **Free** e clique em **Create Web Service**. Em 1–2 minutos o Render te dá uma URL parecida com `https://rastreio-entrega.onrender.com`.

## Como testar

1. No celular do **motoboy**, abra `https://SEU-ENDERECO.onrender.com/motoboy.html`.
2. Preencha o pedido de teste e toque em **"Saí do depósito"**. Aceite a permissão de localização quando o navegador perguntar.
3. Isso já abre o WhatsApp com o link de rastreio pronto — pode mandar pra você mesmo pra testar, ou copiar o link exibido na tela.
4. Abra esse link (o da tela da cliente) em **outro celular ou computador** — você deve ver o motoboy se movendo no mapa em tempo real conforme ele anda.
5. No celular do motoboy, toque em **"Marcar como entregue"** para encerrar.

## Observações importantes

- **Plano gratuito do Render "dorme"** depois de um tempo sem uso — a primeira abertura depois disso pode demorar uns 30-50 segundos. Para deixar sempre ativo (recomendado quando for usar com clientes de verdade), o plano pago mais simples custa hoje uns US$ 7/mês.
- **Mantenha a página do motoboy aberta e em primeiro plano** durante a entrega — se ele trocar de aplicativo (ex: abrir o Waze), o envio da localização pode parar, dependendo do celular.
- O endereço da cliente é localizado no mapa automaticamente (gratuito, via OpenStreetMap). Às vezes não encontra um endereço muito específico — nesse caso o mapa ainda mostra a posição do motoboy normalmente, só não mostra o pino da casa da cliente.
- Este é um protótipo para teste de conceito, não uma versão de produção: não tem banco de dados permanente (os pedidos somem se o servidor reiniciar) nem login/segurança.
