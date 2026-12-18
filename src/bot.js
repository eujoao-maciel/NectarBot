const fs = require("node:fs");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidNewsletter,
  isJidStatusBroadcast,
  makeCacheableSignalKeyStore,
  generateMessageIDV2,
  useMultiFileAuthState,
} = require("@whiskeysockets/baileys");
const { SESSION_DIR, BOT_NAME, PREFIX, SELF_CHAT } = require("./config");
const { renderQrInTerminal } = require("./messaging/qr");
const { getText, resolveChatJid } = require("./messaging/messages");
const { parseCommand } = require("./commands/parser");
const { handleCommand } = require("./commands/handler");

const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_GROUPS = 200;
const MAX_CACHED_MESSAGES = 500;
const PROCESSED_COMMAND_TTL_MS = 10 * 60 * 1000;
const MAX_PROCESSED_COMMANDS = 2000;
const SILENT_LOGGER = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const NON_RECONNECT_REASONS = new Set([
  DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch,
]);

function isTransientServerError(err) {
  if (!err) return false;
  const code = err.output?.statusCode ?? err.data;
  if (code === 500 || code === 408 || code === 503) return true;
  return /internal[- ]server[- ]error|timed out/i.test(err.message || "");
}

function isBaileysRetryServerError(reason) {
  const stack = reason?.stack || "";
  const statusCode = reason?.output?.statusCode;
  const isServerFailure = statusCode === 500 || statusCode === 503;
  return (
    isServerFailure &&
    /sendRetryRequest/.test(stack) &&
    /messages-recv\.(?:js|ts)/.test(stack)
  );
}

function createTtlCache(ttlMs, maxEntries) {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() > entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    delete(key) {
      store.delete(key);
    },
  };
}

function createMessageStore(maxEntries) {
  const store = new Map();
  const keyFor = (key) => (key?.id ? `${key.remoteJid || ""}:${key.id}` : null);
  return {
    save(key, message) {
      const cacheKey = keyFor(key);
      if (!cacheKey || !message) return;
      if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(cacheKey, message);
    },
    get(key) {
      const cacheKey = keyFor(key);
      return cacheKey ? store.get(cacheKey) : undefined;
    },
  };
}

function commandMessageKey(key) {
  if (!key?.id || !key?.remoteJid) return null;
  const sender = key.participant || key.senderPn || (key.fromMe ? "fromMe" : "");
  return `${key.remoteJid}:${sender}:${key.id}`;
}

function createSerializer() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };
}

function wrapSocketSends(sock, { groupCache, messageCache, retryDelayMs }) {
  const serializeSend = createSerializer();
  const runWithRetry = (jid, fn) =>
    serializeSend(async () => {
      try {
        return await fn();
      } catch (err) {
        if (!isTransientServerError(err)) throw err;
        groupCache.delete(jid);
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
        try {
          return await fn();
        } catch (retryErr) {
          if (typeof sock.refreshMediaConn === "function") {
            try {
              await sock.refreshMediaConn(true);
            } catch (_) {
              /* Se mediaConn ficou presa rejeitada no Baileys, força reconexão limpa. */
              sock.end?.(retryErr);
            }
          }
          throw retryErr;
        }
      }
    });

  if (typeof sock.sendMessage === "function") {
    const originalSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options) => {
      const sendOptions = options?.messageId
        ? options
        : { ...options, messageId: generateMessageIDV2(sock.user?.id) };
      const result = await runWithRetry(jid, () => originalSend(jid, content, sendOptions));
      if (result?.key && result?.message) {
        messageCache.save(result.key, result.message);
      }
      return result;
    };
  }

  if (typeof sock.relayMessage === "function") {
    const originalRelay = sock.relayMessage.bind(sock);
    sock.relayMessage = (jid, message, options) =>
      runWithRetry(jid, () => originalRelay(jid, message, options));
  }
}

function cleanupSocket(sock) {
  if (!sock) return;
  try {
    sock.ev?.removeAllListeners?.("creds.update");
    sock.ev?.removeAllListeners?.("connection.update");
    sock.ev?.removeAllListeners?.("messages.upsert");
    sock.ev?.removeAllListeners?.("groups.update");
    sock.ev?.removeAllListeners?.("group-participants.update");
  } catch (_) {
    /* Ignora falha ao remover listeners. */
  }
  try {
    sock.end?.(undefined);
  } catch (_) {
    /* Socket já fechado. */
  }
}

function createBot({
  socketFactory = makeWASocket,
  authState = useMultiFileAuthState,
  fetchVersion = fetchLatestBaileysVersion,
  retryDelayMs = 600,
} = {}) {
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let stopping = false;
  let activeSock = null;
  let connectingPromise = null;
  const groupCache = createTtlCache(GROUP_CACHE_TTL_MS, MAX_CACHED_GROUPS);
  const messageCache = createMessageStore(MAX_CACHED_MESSAGES);
  const processedCommands = createTtlCache(
    PROCESSED_COMMAND_TTL_MS,
    MAX_PROCESSED_COMMANDS,
  );
  const serializeCommand = createSerializer();
  const handleUnhandledRejection = (reason) => {
    if (isBaileysRetryServerError(reason)) {
      console.warn(
        "O WhatsApp recusou temporariamente o pedido automático de reenvio de uma mensagem; o Baileys não aguardou essa operação. O bot continuará ativo.",
        reason.stack || reason,
      );
      return;
    }

    // Preserve o comportamento padrão do Node para rejeições não relacionadas.
    process.removeListener("unhandledRejection", handleUnhandledRejection);
    setImmediate(() => {
      throw reason;
    });
  };
  process.on("unhandledRejection", handleUnhandledRejection);

  async function resolveWaVersion() {
    try {
      const { version } = await fetchVersion();
      return version;
    } catch (err) {
      console.warn(
        "Não foi possível obter a versão mais recente do WhatsApp Web:",
        err.message,
      );
      return undefined;
    }
  }

  function scheduleReconnect(statusCode) {
    if (stopping || NON_RECONNECT_REASONS.has(statusCode)) {
      if (NON_RECONNECT_REASONS.has(statusCode)) {
        console.error(
          `Conexão encerrada (${statusCode}): sessão substituída ou incompatível. Reconexão automática interrompida.`,
        );
      }
      return;
    }
    const delay = Math.min(1000 * 2 ** reconnectAttempts, 30000);
    if (statusCode === DisconnectReason.loggedOut) {
      fs.rmSync(SESSION_DIR, { recursive: true, force: true });
      console.log("Sessão encerrada. Vou solicitar um novo QR.");
    }
    reconnectAttempts += 1;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(
      () =>
        connect().catch((err) =>
          console.error("Falha ao reconectar:", err.message),
        ),
      delay,
    );
  }

  async function openConnection() {
    const { state, saveCreds } = await authState(SESSION_DIR);
    if (stopping) return null;
    const version = await resolveWaVersion();
    if (stopping) return null;

    const auth = state?.keys
      ? {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, SILENT_LOGGER),
        }
      : state;

    cleanupSocket(activeSock);
    const sock = socketFactory({
      ...(version ? { version } : {}),
      auth,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      cachedGroupMetadata: async (jid) => {
        const cached = groupCache.get(jid);
        if (cached) return cached;
        if (typeof activeSock?.groupMetadata !== "function") return undefined;
        try {
          const metadata = await activeSock.groupMetadata(jid);
          if (metadata) groupCache.set(jid, metadata);
          return metadata;
        } catch (_) {
          return undefined;
        }
      },
      getMessage: async (key) => messageCache.get(key),
    });
    activeSock = sock;
    wrapSocketSends(sock, { groupCache, messageCache, retryDelayMs });

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("groups.update", (updates) => {
      for (const update of updates || []) {
        if (update?.id) groupCache.delete(update.id);
      }
    });
    sock.ev.on("group-participants.update", ({ id }) => {
      if (id) groupCache.delete(id);
    });
    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (sock !== activeSock) return;
      if (qr) {
        try {
          console.log(
            "\nEscaneie o QR Code abaixo pelo WhatsApp > Dispositivos conectados:\n",
          );
          console.log(renderQrInTerminal(qr));
        } catch (err) {
          console.error("Erro ao exibir o QR Code:", err.message);
        }
      }
      if (connection === "open") {
        reconnectAttempts = 0;
        console.log(`${BOT_NAME} conectado. Envie ${PREFIX}menu para começar.`);
      }
      if (connection === "close" && !stopping) {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (
          statusCode !== DisconnectReason.loggedOut &&
          !NON_RECONNECT_REASONS.has(statusCode)
        ) {
          const delay = Math.min(1000 * 2 ** reconnectAttempts, 30000);
          const reason = lastDisconnect?.error?.message || "desconhecido";
          console.warn(
            `Conexão fechada (${statusCode ?? "sem código"}: ${reason}). Reconectando em ${Math.round(delay / 1000)}s...`,
          );
        }
        scheduleReconnect(statusCode);
      }
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify" || sock !== activeSock) return;
      for (const raw of messages) {
        if (raw?.key && raw?.message) {
          messageCache.save(raw.key, raw.message);
        }
        const remoteJid = raw?.key?.remoteJid;
        if (
          !raw?.message ||
          !remoteJid ||
          isJidStatusBroadcast(remoteJid) ||
          isJidBroadcast(remoteJid) ||
          isJidNewsletter(remoteJid) ||
          (!SELF_CHAT && raw.key.fromMe)
        ) {
          continue;
        }
        if (!parseCommand(getText(raw).trim())) continue;
        const commandKey = commandMessageKey(raw.key);
        if (commandKey && processedCommands.get(commandKey)) continue;
        if (commandKey) processedCommands.set(commandKey, true);
        serializeCommand(() =>
          handleCommand(sock, raw).catch(async (err) => {
            const code = err?.output?.statusCode ?? err?.data;
            console.error(
              `Falha ao processar mensagem (${remoteJid}, código=${code ?? "n/a"}):`,
              err.stack || err.message,
            );
            const userMessage = isTransientServerError(err)
              ? "Não consegui processar isso agora por uma falha temporária do WhatsApp. Tente novamente em instantes."
              : `Não consegui processar isso. ${err.message}`;
            try {
              const targetJid = resolveChatJid(raw) || remoteJid;
              await sock.sendMessage(
                targetJid,
                { text: userMessage },
                { quoted: raw },
              );
            } catch (_) {
              /* Conexão indisponível. */
            }
          }),
        );
      }
    });
    return sock;
  }

  async function connect() {
    if (stopping) return null;
    if (!connectingPromise) {
      connectingPromise = openConnection()
        .catch((err) => {
          if (!stopping) {
            console.error("Não foi possível abrir a conexão:", err.message);
            scheduleReconnect();
          }
          throw err;
        })
        .finally(() => {
          connectingPromise = null;
        });
    }
    return connectingPromise;
  }

  function stop() {
    stopping = true;
    process.removeListener("unhandledRejection", handleUnhandledRejection);
    clearTimeout(reconnectTimer);
    cleanupSocket(activeSock);
    activeSock = null;
  }

  return { connect, stop };
}

module.exports = { createBot, isTransientServerError };
