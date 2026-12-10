# Servidor do RFT 27 — como colocar no ar (Render, grátis)

Este é o servidor que o jogo usa para salas online. Ele precisa estar rodando em algum lugar da internet;
o endereço dele é o que você digita no jogo em **SALAS > SERVIDOR**.
(Sem isso, o jogo tenta conectar no próprio celular, `ws://127.0.0.1:9080`, e dá "NÃO FOI POSSÍVEL CONECTAR".)

## Passo 1 — GitHub (guardar estes arquivos)
1. Entre em https://github.com (crie a conta se não tiver).
2. **New repository** > nome `rft27-server` > Create repository.
3. Na página do repositório: **uploading an existing file** > envie estes arquivos:
   `server.js`, `package.json`, `render.yaml`, `test.js` > **Commit changes**.

## Passo 2 — Render (rodar o servidor)
1. Entre em https://render.com com a conta do GitHub.
2. **New +** > **Web Service** > escolha o repositório `rft27-server`.
3. Confira: Runtime **Node** · Build Command `npm install` · Start Command `node server.js` ·
   Instance Type **Free** · Health Check Path `/health`. Clique em **Create Web Service**.
4. Espere aparecer **Live** (uns 2 minutos). No topo fica o endereço, algo como `https://rft27-server.onrender.com`.
5. Abra esse endereço no navegador: tem que aparecer **RFT 27 server OK**.

## Passo 3 — No jogo
**SALAS > SERVIDOR** e digite o endereço trocando `https://` por `wss://`:
`wss://rft27-server.onrender.com`  (sem porta). Depois **SALVAR** e **ATUALIZAR**.
Nos dois celulares use o MESMO endereço.

## Avisos
- Plano grátis: sem uso por ~15 min o servidor dorme e leva ~50 s para acordar na próxima conexão
  (o jogo espera até 75 s). Abra o endereço no navegador antes de jogar para acordá-lo.
- Para conferir de fora: `node test.js wss://rft27-server.onrender.com` (precisa do Node 22+) deve terminar com "TUDO CERTO".

## Alternativa sem internet de verdade: Termux (no próprio celular, mesma rede Wi-Fi)
```
pkg update && pkg install nodejs -y
# copie a pasta com estes arquivos para o celular e entre nela
node server.js
```
No jogo: `ws://IP-DO-CELULAR-DO-SERVIDOR:9080` (veja o IP com `pkg install net-tools -y` e `ifconfig`, interface wlan0).
