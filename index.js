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

  const BOT_GROUP = process.env.BOT_GROUP || '1'
  for (const owner of cfg.owners) {
    const group = { ownerPos: null, ownerYaw: null, formation: false, formYaw: 0, formBase: null, rowCount: owner.bots.length, gearBusy: false, gearActive: null, teleportAt: 0 } // общее состояние группы
    // разделение армии на два процесса (против лагов): половина ботов в каждом
    let myBots = owner.bots
    let slotOffset = 0
    if (owner.bots.length > 3) {
      const half = Math.ceil(owner.bots.length / 2)
      if (BOT_GROUP === '2') { myBots = owner.bots.slice(half); slotOffset = half } else { myBots = owner.bots.slice(0, half) }
      console.log(`[*] Процесс ${BOT_GROUP}: ${myBots.length} ботов: ${myBots.join(', ')}`)
    } else if (BOT_GROUP !== '1') {
      myBots = [] // маленькие пары живут ТОЛЬКО в первом процессе - иначе война логинов!
    }
    const ctxs = myBots.map((name, idx) => ({
      name,
      ownerName: owner.name,
      group,
      // свой угол в кольце вокруг владельца и позиция в ряду: боты окружают его, а не толпятся
      slotAngle: (Math.PI * 2 * (idx + slotOffset)) / owner.bots.length + Math.PI / 4,
      slotIndex: idx + slotOffset,
      bot: null,
      restarting: false,
      needsGear: false,
      inGearTurn: false,
      gearMode: false,
      gearPhase: null
    }))
    const gearService = new GearService(owner.name, ctxs, cfg)
    group.ctxs = ctxs // чтобы боты видели, кто ещё в группе (ИИ-ответчики)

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
        if (on && group.formation) {
          if (group.ownerYaw != null) group.formYaw = group.ownerYaw // повторная команда - освежаем направление ряда
          return
        }
        if (group.formation === on) return // команда слышна всем ботами - обрабатываем один раз
        group.formation = on
        if (on && group.ownerYaw != null) group.formYaw = group.ownerYaw // ряд фиксируем по взгляду владельца
        if (on && group.ownerPos) group.formBase = { x: group.ownerPos.x, y: group.ownerPos.y, z: group.ownerPos.z } // строй стоит НА МЕСТЕ
        if (!on) group.formBase = null
        console.log(`[*] ${owner.name}: ${on ? 'Стройся!' : 'Разойдись!'} (formYaw=${group.formYaw.toFixed(2)}, ownerYaw=${group.ownerYaw == null ? 'нет' : group.ownerYaw.toFixed(2)})`)
        if (ctx.bot) {
          ctx.bot.chat(on ? `${ctx.name}: выстраиваюсь в ряд!` : `${ctx.name}: рассредоточился!`)
        }
      }
      ctx.onTeleportCommand = () => {
        // настоящий /tp (работает, если бота опнуть на сервере) + мгновенный прибег к владельцу
        try { ctx.bot.chat(`/tp ${ctx.bot.username} ${owner.name}`) } catch (e) {}
        ctx.teleportUntil = Date.now() + 30000
        if (Date.now() - group.teleportAt > 5000) {
          group.teleportAt = Date.now()
          console.log(`[*] ${owner.name}: "тп рабы" - бегу к владельцу!`)
        }
      }
    }

    groups.push({ owner: owner.name, ctxs, gearService })
  }

  // ---------- запуск с переподключением ----------
  function startBot (ctx) {
    if (shuttingDown.value) return
    // СТАРОГО бота убиваем ДО нового входа - иначе двойной вход
    // ("You logged in from another location") и бесконечные перезаходы
    if (ctx.currentBot) {
      const old = ctx.currentBot
      ctx.currentBot = null
      try { old.removeAllListeners('end') } catch (e) {}
      try { old.quit('reconnect') } catch (e) {}
      try { if (old._client) old._client.end() } catch (e) {}
    }
    let bot
    try {
      bot = makeBot(ctx, cfg, version)
    } catch (e) {
      console.log(`[${ctx.name}] не смог создать бота: ${e.message}`)
      scheduleRestart(ctx)
      return
    }
    ctx.currentBot = bot

    bot.on('end', (reason) => {
      if (ctx.currentBot !== bot) return // старый/зомби-бот - игнорируем
      ctx.currentBot = null
      console.log(`[${ctx.name}] отключился (${String(reason)})`)
      scheduleRestart(ctx, String(reason))
    })
    // ошибка соединения тоже перезапускает (иначе бот зависает навсегда)
    bot.on('error', (err) => {
      console.log(`[${ctx.name}] ошибка: ${err.message}`)
      if (ctx.currentBot === bot && !bot.entity) scheduleRestart(ctx)
    })
    // Watchdog: не вошёл в игру за 150 секунд (зависший логин) - перезапуск
    const watchdog = setTimeout(() => {
      if (ctx.currentBot === bot && !bot.entity) {
        console.log(`[${ctx.name}] не вошёл за 150 сек - перезапуск`)
        scheduleRestart(ctx)
      }
    }, 150000)
    bot.once('spawn', () => clearTimeout(watchdog))
  }

  function scheduleRestart (ctx, reason) {
    if (shuttingDown.value || ctx.restarting) return
    ctx.restarting = true
    // случайная задержка - чтобы боты не переподключались одновременно (Paper connection throttle)
    let delay = 30000 + Math.floor(Math.random() * 45000)
    // "You logged in from another location" - значит кто-то ещё с этим ником: ждём ДОЛЬШЕ
    if (reason && /another location|logged in/i.test(reason)) delay += 90000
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
