// A Telegram bot that bets Bitcoin from each person's own wallet, and never holds a private key of theirs.
//
//   TG_BOT_TOKEN=...  MASTER_SECRET=<at least 32 random characters>  node examples/telegram-bot.mjs
//
// /start    sends the person a link. They approve $5 a bet, $25 a week, for 30 days, in their own wallet.
// up 5      bets $5 that BTC closes higher this round. down 5 bets lower.
// status    what is left this week.
//
// The bot holds one secret (MASTER_SECRET). Each person's session key is derived from it and their Telegram id.
// That key can only bet inside the limit its owner approved, and only pay winnings back to that owner.
import { NotOpen, Session } from '@yosuku/sessions/predict';
import { fileStore } from '@yosuku/sessions/node';

const TOKEN = process.env.TG_BOT_TOKEN, MASTER = process.env.MASTER_SECRET;
if (!TOKEN || !MASTER) throw new Error('Set TG_BOT_TOKEN and MASTER_SECRET.');
const store = fileStore('.sessions');
const tg = (method, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const say = (chat, text) => tg('sendMessage', { chat_id: chat, text });

async function handle(m) {
  if (m.chat.type !== 'private' || !m.text) return;                 // money talk stays in private chats
  const session = await Session.derive(MASTER, `tg:${m.from.id}`, { store });
  const text = m.text.trim().toLowerCase();

  if (text === '/start') {
    await say(m.chat.id, `Approve a limit in your own wallet. I never see your key:\n${session.approvalLink({ perBet: 5, perWeek: 25, days: 30 })}`);
    const owner = await session.waitForOwner();
    return say(m.chat.id, owner ? `Connected to the wallet ending ${owner.slice(-4)}. Try: up 5` : 'No approval yet. Send /start when you are ready.');
  }
  if (text === 'status') {
    const s = await session.status();
    return say(m.chat.id, s ? `$${s.leftThisWeek.toFixed(2)} left this week, up to $${s.perBet.toFixed(2)} a bet (${s.state}).` : 'Not connected. Send /start.');
  }
  const bet = /^(up|down)\s+(\d+(?:\.\d{1,2})?)$/.exec(text);
  if (!bet) return say(m.chat.id, 'Say: up 5, down 5, or status.');
  try {
    // The Telegram message id is the request id: a redelivered message can never bet twice.
    const r = await session.bet({ side: bet[1], usd: Number(bet[2]), requestId: `tg-${m.chat.id}-${m.message_id}` });
    await say(m.chat.id, r.say);
    setTimeout(() => session.sweep().then((usd) => usd && say(m.chat.id, `$${usd.toFixed(2)} went back to your wallet.`)).catch(() => {}), Date.parse(r.closesAt) - Date.now() + 120_000);
  } catch (e) {
    await say(m.chat.id, e instanceof NotOpen ? `Bets go on a round's opening price. The next round opens in ${e.opensInSeconds} seconds.` : e.message);
  }
}

for (let offset = 0; ;) {
  const r = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }).catch(() => null);
  for (const u of r?.result ?? []) { offset = u.update_id + 1; if (u.message) handle(u.message).catch((e) => console.error(e.message)); }
}
