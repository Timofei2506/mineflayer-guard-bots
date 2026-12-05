'use strict'

// Точка входа: поднимает 6 ботов, держит их в игре, переподключает при обрыве.
// Запуск: node index.js  (окружение: MC_HOST, MC_PORT, MC_VERSION, RUN_MINUTES)

const cfg = require('./config')
const { pickVersion } = require('./version')
const { makeBot } = require('./bot')
const { GearService } = require('./gear')

async function main () {
  console.log(`[*] Сервер: ${cfg.host}:${cfg.port}`)
  const version = await pickVersion(cfg)
  console.log(`[*] Версия клиента: ${version}`)

  const shuttingDown = { value: false }

  // ---------- контексты ботов ----------
  const groups = []

  for (const owner of cfg.owners) {
    const group = { ownerPos: null, formation: false, gearBusy: false, gearActive: null } // общее состояние группы
    const ctxs = owner.bots.map((name, idx) => ({
      name,
      ownerName: owner.name,
      group,
      // свой угол в кольце вокруг владельца: боты окружают его, а не толпятся
      slotAngle: (Math.PI * 2 * idx) / owner.bots.length + Math.PI / 4,
      bot: null,
      restarting: false,
      needsGear: false,
      inGearTurn: false,
      gearMode: false,
      gearPhase: null
    }))
    const gearService = new GearService(owner.name, ctxs, cfg)

    for (const ctx of ctxs) {
      ctx.onGearCommand = () => {
        console.log(`[*] ${owner.name}: команда "Подойдите за бронёй"`)
        gearService.triggerAll('команда владельца')
      }
      ctx.onRespawn = () => {
        // "и так же у рэгзэна" - после смерти бот сам встаёт в очередь за новым комплектом
        setTimeout(() => gearService.triggerOne(ctx, 'после респавна'), 3000)
      }
      ctx.onFormCommand = (on) => {
        if (group.formation === on) return // команда слышна всем ботами - обрабатываем один раз
        group.formation = on
        console.log(`[*] ${owner.name}: ${on ? 'Стройся!' : 'Разойдись!'}`)
        if (ctx.bot) {
          ctx.bot.chat(on ? `${ctx.name}: выстраиваюсь вокруг владельца!` : `${ctx.name}: рассредоточился!`)
        }
      }
    }

    groups.push({ owner: owner.name, ctxs, gearService })
  }

  // ---------- запуск с переподключением ----------
  function startBot (ctx) {
    if (shuttingDown.value) return
    let bot
    try {
      bot = makeBot(ctx, cfg, version)
    } catch (e) {
      console.log(`[${ctx.name}] не смог создать бота: ${e.message}`)
      scheduleRestart(ctx)
      return
    }

    bot.on('end', (reason) => {
      console.log(`[${ctx.name}] отключился (${String(reason)})`)
      scheduleRestart(ctx)
    })
  }

  function scheduleRestart (ctx) {
    if (shuttingDown.value || ctx.restarting) return
    ctx.restarting = true
    // случайная задержка - чтобы боты не переподключались одновременно (Paper connection throttle)
    const delay = cfg.reconnectDelayMs + Math.floor(Math.random() * 15000)
    console.log(`[${ctx.name}] переподключение через ${Math.round(delay / 1000)} сек...`)
    setTimeout(() => {
      ctx.restarting = false
      startBot(ctx)
    }, delay)
  }

  // Стартуем ботов с небольшой задержкой между логинами (анти-флуд)
  let delay = 0
  for (const g of groups) {
    for (const ctx of g.ctxs) {
      setTimeout(() => startBot(ctx), delay)
      delay += cfg.loginStaggerMs
    }
  }

  // ---------- ограничение времени работы (GitHub Actions: джоба <= 6 часов) ----------
  if (cfg.runMinutes > 0) {
    console.log(`[*] Работаю ${cfg.runMinutes} мин., затем завершусь (cron на GitHub Actions запустит заново)`)
    setTimeout(() => {
      console.log('[*] Время запуска вышло - завершаюсь')
      shuttingDown.value = true
      process.exit(0)
    }, cfg.runMinutes * 60 * 1000)
  }

  process.on('SIGINT', () => { shuttingDown.value = true; process.exit(0) })
  process.on('SIGTERM', () => { shuttingDown.value = true; process.exit(0) })
}

main().catch((e) => {
  console.error('[!] Фатальная ошибка:', e)
  process.exit(1)
})
