// @ctx telegram.ctx
import { Telegraf } from 'telegraf';
import { defaultProvider } from '../../../../packages/agent-pool-mcp/src/runner/provider-policy.js';

let bot;
let alertChatId;

/** One bot poller per token: only one backend sharing the portal config runs it (see PluginLoader). */
export const singleton = true;

/**
 * @param {object} portalAPI
 * @param {object} config
 */
export async function init(portalAPI, config) {
  if (!config.token) {
    console.error(`🔴 [TelegramPlugin] Missing bot token in configuration.`);
    return;
  }
  
  bot = new Telegraf(config.token);
  alertChatId = config.alertChatId || null;
  // An enabled provider from the central provider policy; the model comes from the routing policy
  // unless `config.model` overrides it.
  let targetAdapterType = config.adapterType || defaultProvider();

  bot.on('text', async (ctx) => {
    let prompt = ctx.message.text;
    // Waits for a free adapter and host capacity instead of turning the message away.
    let {
      adapter,
      refusal,
    } = await portalAPI.adapterPool?.acquireWhenAdmitted(targetAdapterType, {
      onWait: waiting => ctx.reply(`⏳ ${waiting.message}`).catch(() => {}),
    }) ?? {};

    if (!adapter) {
      await ctx.reply(refusal ? `⚠️ ${refusal.message}` : `⚠️ The ${targetAdapterType} agent pool is disabled.`);
      return;
    }
    
    let statusMsg;
    try {
      statusMsg = await ctx.reply('⏳ Thinking...');
    } catch (e) {
      console.error('Telegram API error on reply:', e);
      portalAPI.adapterPool?.release(adapter);
      return;
    }
    
    try {
      // Execute via the portal's AdapterPool
      const result = await adapter.run({
        prompt: prompt,
        model: config.model || null,
        cwd: process.cwd(),
        timeout: config.timeout || 300
      });
      
      let replyText = result.response || '';
      
      // Telegraf message max length is 4096, but we will just truncate for the alpha if it's too long
      let safeText = replyText.length > 4000 ? replyText.substring(0, 4000) + '...[truncated]' : replyText;
      
      await ctx.telegram.editMessageText(
        ctx.chat.id, 
        statusMsg.message_id, 
        null, 
        safeText
      );
    } catch (err) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, 
        statusMsg.message_id, 
        null, 
        `❌ Error: ${err.message}`
      );
    } finally {
      portalAPI.adapterPool?.release(adapter);
    }
  });

  // Enable graceful stop
  process.once('SIGINT', () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));

  await bot.launch();
  console.log('✅ [TelegramPlugin] Bot launched and listening.');
}

/** Cleanup plugin resources. */
export async function destroy() {
  if (bot) {
    try {
      bot.stop('Plugin destroyed');
    } catch (e) {}
    bot = null;
  }
}

/**
 * Receive system alerts (crash, error, etc.) and forward to alertChatId.
 * @param {{ type: string, server?: string, message: string }} alert
 */
export function onAlert(alert) {
  if (!bot || !alertChatId) return;
  let text = `⚠️ *Portal Alert*\n\`${alert.type}\`: ${alert.message}`;
  bot.telegram.sendMessage(alertChatId, text, { parse_mode: 'Markdown' }).catch((err) => {
    console.error('[telegram] Failed to send alert:', err.message);
  });
}

export default { singleton, init, destroy, onAlert };
