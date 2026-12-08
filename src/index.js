require("dotenv").config();

const { createBot } = require("./bot");

const bot = createBot();
function shutdown() {
  bot.stop();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

bot.connect().catch((err) => {
  console.error("Não foi possível iniciar o bot:", err.message);
  process.exitCode = 1;
});
