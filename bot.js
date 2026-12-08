'use strict'

// Ядро бота: подключение, слежение за владельцем, охрана от мобов и агрессивных игроков,
// без френдли-файра (друг друга и владельцев не бьём).

const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { gearStatus } = require('./gear')

const HOSTILE_MOBS = new Set([
  'zombie', 'zombie_villager', 'zombie_pigman', 'zombified_piglin', 'husk', 'drowned',
  'skeleton', 'stray', 'wither_skeleton', 'bogged',
  'creeper', 'spider', 'cave_spider', 'witch',
  'enderman', 'endermite', 'silverfish', 'slime', 'magma_cube',
  'blaze', 'ghast', 'shulker', 'guardian', 'elder_guardian', 'phantom',
  'pillager', 'vindicator', 'evoker', 'vex', 'ravager', 'illusioner',
  'hoglin', 'zoglin', 'piglin', 'piglin_brute',
  'warden', 'breeze', 'creaking', 'wither', 'ender_dragon', 'giant'
])

const SWORD_PRIORITY = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword']

function makeFriendlyChecker (friendlySet) {
  return (username) => !!username && friendlySet.has(username.toLowerCase())
}

function isHostileEntity (e) {
  if (!e) return false
  const t = (e.type || '').toLowerCase()
  if (t === 'hostile') return true
  const name = (e.name || e.mobType || '').toLowerCase()
  return HOSTILE_MOBS.has(name)
}

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

// ============================================================
// makeBot: создаёт бота и все обработчики. ctx - постоянный
// объект состояния, переживающий реконнекты (ctx.bot меняется).
// ============================================================
function makeBot (ctx, cfg, version) {
  const isFriendly = makeFriendlyChecker(cfg.FRIENDLY)

  const bot = mineflayer.createBot({
    host: cfg.host,
    port: cfg.port,
    username: ctx.name,
    version,
    auth: 'offline',
    hideErrors: true
  })
  ctx.bot = bot

  // ===== Совместимость с современными серверами (1.20.3+ / 26.x) =====
  // 1) Ресурс-пак в configuration-фазе: статусы в НОВОМ порядке
  //    (0 = accepted, 3 = downloaded). В старом порядке (3->0) Paper/Velocity
  //    ждут ответа вечно и не пускают в игру - поэтому переопределяем плагин.
  try {
    bot._client.removeAllListeners('add_resource_pack')
    bot._client.removeAllListeners('resource_pack_send')
    const answerPack = (data) => {
      try {
        const uuid = data && data.uuid
        if (uuid !== undefined && uuid !== null) {
          bot._client.write('resource_pack_receive', { uuid, result: 0 })
          bot._client.write('resource_pack_receive', { uuid, result: 3 })
        } else {
          bot._client.write('resource_pack_receive', { result: 0 })
          bot._client.write('resource_pack_receive', { result: 3 })
        }
        bot.emit('resourcePack', data && data.url, uuid)
      } catch (e) { /* не смог ответить */ }
    }
    bot._client.on('add_resource_pack', answerPack)
    bot._client.on('resource_pack_send', answerPack)

    // 2) keep_alive в configuration-фазе (в play отвечает сам minecraft-protocol)
    bot._client.on('keep_alive', (data) => {
      if (bot._client.state === 'configuration') {
        try { bot._client.write('keep_alive', data) } catch (e) {}
      }
    })

    // 3) "Кодекс поведения" (26.x) - принимаем, иначе сервер ждёт
    bot._client.on('code_of_conduct', () => {
      try { bot._client.write('accept_code_of_conduct', {}) } catch (e) {}
    })

    // 4) ping в configuration -> pong
    bot._client.on('ping', (data) => {
      if (bot._client.state === 'configuration') {
        try { bot._client.write('pong', { id: data.id }) } catch (e) {}
      }
    })
  } catch (e) { /* старые версии протокола */ }

  bot.loadPlugin(pathfinder)

  // ---------- состояние ----------
  ctx.target = null               // текущая цель атаки (entity)
  ctx.recentAttackers = ctx.recentAttackers || new Map() // id -> timestamp истечения
  ctx.lastOwnerPos = ctx.lastOwnerPos || null
  ctx.lastEat = 0
  ctx.movementKey = ''

  const ownerName = ctx.ownerName

  function ownerEntity () {
    const players = bot.players || {}
    for (const key of Object.keys(players)) {
      const p = players[key]
      if (p && p.username && p.username.toLowerCase() === ownerName.toLowerCase() && p.entity) return p.entity
    }
    return null
  }

  // ---------- движение: формации вокруг владельца ----------
  // Каждый бот имеет свой угол (slotAngle), поэтому они окружают владельца, а не толпятся в одной точке
  function ringTargetPos (radius) {
    const base = (ctx.group && ctx.group.ownerPos) || ctx.lastOwnerPos
    if (!base) return null
    const a = ctx.slotAngle || 0
    return { x: base.x + radius * Math.cos(a), y: base.y, z: base.z + radius * Math.sin(a) }
  }

  // Ряд ("Стройся"): шеренги перед владельцем поперёк его взгляда.
  // Максимум maxPerRow в шеренге - иначе с 27 ботами ряд уходит на 20+ блоков в стороны.
  // Задние шеренги выстраиваются ПОЗАДИ передней, шаг 2.2 блока вглубь.
  function rowTargetPos (mode) {
    // 'front' - статичный строй перед владельцем (стройся); 'back' - ровный эскорт за спиной
    const g = ctx.group
    const staticRow = mode === 'front'
    const base = (staticRow && g && g.formBase) ? g.formBase : ((g && g.ownerPos) || ctx.lastOwnerPos)
    if (!base) return null
    const yaw = staticRow ? ((g && g.formYaw != null) ? g.formYaw : 0) : ((g && g.ownerYaw != null) ? g.ownerYaw : 0)
    const n = (g && g.rowCount) || 1
    const per = Math.min(cfg.formation.maxPerRow || 9, n)
    const rowIdx = Math.floor((ctx.slotIndex || 0) / per)
    const col = (ctx.slotIndex || 0) % per
    const inRow = Math.min(per, n - rowIdx * per)
    const k = col - (inRow - 1) / 2
    const fx = -Math.sin(yaw); const fz = Math.cos(yaw) // вперёд по взгляду владельца
    const rx = -Math.cos(yaw); const rz = -Math.sin(yaw) // вправо
    const d = (mode === 'back' ? -4 : cfg.formation.rowDistance) + rowIdx * 2.2
    const s = cfg.formation.rowSpacing
    return { x: base.x + fx * d + rx * k * s, y: base.y, z: base.z + fz * d + rz * k * s }
  }

  function setGoal (key, makeGoal, dynamic) {
    if (ctx.movementKey === key) return
    ctx.movementKey = key
    try {
      bot.pathfinder.setGoal(makeGoal ? makeGoal() : null, !!dynamic)
    } catch (e) { /* pathfinder может быть не готов */ }
  }

  // Движение к точке БЕЗ постоянных сбросов пути.
  // ГЛАВНОЕ: пока бот идёт или прыгает - цель НЕ трогаем! Сброс цели в середине прыжка
  // = бот никогда не залезет ни на блок, ни по ступенькам (это и ломало навигацию).
  // Своя цель: упор по XZ с контролем высоты. Обычный GoalNearXZ принимает ЛЮБУЮ высоту -
  // бот может «дойти» в подвал под точкой; GoalNear по 3D не достижим на ступенях.
  class GoalXZNear {
    constructor (x, y, z, range, yTol = 2.5) {
      this.x = Math.floor(x)
      this.y = y
      this.z = Math.floor(z)
      this.rangeSq = range * range
      this.yTol = yTol
    }

    heuristic (node) {
      const dx = this.x - node.x
      const dz = this.z - node.z
      const dy = this.y - node.y
      return Math.sqrt(dx * dx + dz * dz) + Math.abs(dy) * 0.5
    }

    isEnd (node) {
      const dx = this.x - node.x
      const dz = this.z - node.z
      return (dx * dx + dz * dz) <= this.rangeSq && Math.abs(node.y - this.y) <= this.yTol
    }

    hasChanged () { return false }

    isValid () { return true }
  }

  function moveTo (key, target, range, driftMax = 5) {
    const now = Date.now()
    const drift = !ctx.goalPos ? 999
      : Math.abs(ctx.goalPos.x - target.x) + Math.abs(ctx.goalPos.z - target.z)
    const keyChanged = ctx.movementKey !== key
    if (!keyChanged && drift <= driftMax) return // цель почти та же - путь не трогаем (меньше рывков)

    const pos = bot.entity.position
    const moving = ctx._lastPos && pos.distanceTo(ctx._lastPos) > 0.1
    ctx._lastPos = pos.clone()
    if (moving) {
      ctx._stillSince = 0
    } else if (!ctx._stillSince) {
      ctx._stillSince = now
    }
    const stillFor = ctx._stillSince ? now - ctx._stillSince : 0

    if (!keyChanged) {
      // бот в движении (идёт/прыгает) - не мешаем, пока цель не уехала далеко
      if (moving && drift < 6 && now - (ctx.goalSetAt || 0) < 4000) return
      // бот стоит, но ещё НЕ дошёл до старой цели - возможно прыгает/преодолевает, ждём до 3с
      const distToGoal = ctx.goalPos
        ? Math.hypot(pos.x - ctx.goalPos.x, pos.z - ctx.goalPos.z)
        : 999
      if (distToGoal > 1.5 && stillFor < 3000) return
    }

    ctx.movementKey = key
    ctx.goalPos = { x: target.x, y: target.y, z: target.z }
    ctx.goalSetAt = now
    try {
      // упор по XZ с допуском по высоте - доходит и на ступенях, и на неровном месте,
      // но не «приходит» в подвал под точкой
      bot.pathfinder.setGoal(new GoalXZNear(target.x, target.y, target.z, range), false)
    } catch (e) { /* не готов */ }
  }

  // Довести до точки РОВНО; заняв место - встать и смотреть ПРЯМО на владельца:
  // точка взгляда на уровне глаз => голова без наклона (не в пол и не в небо).
  function settleOrMove (key, target, moveRange, settleDist, driftMax, faceYaw) {
    const pos = bot.entity.position
    const distXZ = Math.hypot(pos.x - target.x, pos.z - target.z)
    if (distXZ < settleDist) {
      setGoal(key + 'face', null, false)
      if (distXZ > 0.22) {
        // занял место - подтягиваемся к точке мелкими шажками (позиция МАКСИМАЛЬНО точная)
        try {
          bot.lookAt(pos.offset(target.x - pos.x, 1.62, target.z - pos.z), true)
          bot.setControlState('forward', true)
          setTimeout(() => { try { bot.setControlState('forward', false) } catch (e) {} }, 220)
        } catch (e) { console.log(`[${ctx.name}] ошибка подгона: ${e.message}`) }
        return
      }
      try { bot.setControlState('forward', false) } catch (e) {}
      try {
        if (faceYaw != null) {
          // строй: все как один смотрят ПРЯМО - одинаковый поворот, голова без наклона
          bot.look(faceYaw, 0, true).then(() => {
            if (ctx._faceLog !== key + faceYaw) {
              ctx._faceLog = key + faceYaw
              console.log(`[${ctx.name}] строй: взгляд поставлен (цель ${faceYaw.toFixed(2)}, стало yaw ${bot.entity.yaw.toFixed(2)})`)
            }
          }).catch((e) => console.log(`[${ctx.name}] ошибка взгляда: ${e.message}`))
        } else {
          // смотрим ИМЕННО на владельца - прямо в его сторону, в голову
          const oe2 = ownerEntity()
          const look = (oe2 && oe2.position) || ctx.lastOwnerPos
          if (look) bot.lookAt(look.offset(0, 1.55, 0), true).catch(() => {})
        }
      } catch (e) { console.log(`[${ctx.name}] ошибка взгляда: ${e.message}`) }
      return
    }
    moveTo(key, target, moveRange, driftMax)
  }

  function moveRing (radius) {
    const t = ringTargetPos(radius)
    if (t) {
      settleOrMove('ring', t, 1.2, 1.3, 3)
    } else if (ctx.lastOwnerPos) {
      setGoal('tolast', () => new goals.GoalNear(ctx.lastOwnerPos.x, ctx.lastOwnerPos.y, ctx.lastOwnerPos.z, 3), false)
    } else {
      setGoal('idle', null, false)
    }
  }

  function movementTick () {
    if (!bot.entity) return
    if (ctx.building) return // строит коробку - движением не управляем
    // команда "стойте" - стоим на месте, никуда не идём (атака рядом остаётся)
    if (ctx.frozen) {
      setGoal('frozen', null, false)
      return
    }
    // всегда помним, где владелец (даже в бою) - и для себя, и для группы
    const oe = ownerEntity()
    if (oe && oe.position) {
      ctx.lastOwnerPos = oe.position.clone()
      if (ctx.group) {
        ctx.group.ownerPos = oe.position.clone()
        if (typeof oe.yaw === 'number') ctx.group.ownerYaw = oe.yaw
      }
    }
    if (ctx.gearMode) {
      // очередь за бронёй НИКОГДА не важнее боя: есть цель - драться, броня подождёт
      const t = ctx.target
      if (t && t.health > 0 && t.isValid !== false && t.position) {
        ctx.abortGear = true
        ctx.fightTarget = null // переустановить цель движения (gear.js мог её сбросить)
      } else {
        ctx.movementKey = ''
        return
      }
    }
    const t = ctx.target
    if (t && t.position && t.isValid !== false && t.health > 0) {
      // цель ставим один раз: GoalFollow сам динамически следит за врагом
      if (ctx.fightTarget !== t) {
        ctx.fightTarget = t
        ctx.goalPos = null
        ctx.movementKey = ''
        setGoal('fight', () => new goals.GoalFollow(t, 2), true)
      }
      return
    }
    ctx.fightTarget = null
    // ПОВОДОК: уплыл слишком далеко от владельца - срочно возвращаемся
    const ownerPos = (ctx.group && ctx.group.ownerPos) || ctx.lastOwnerPos
    if (ownerPos && bot.entity.position.distanceTo(ownerPos) > (cfg.formation.leash || 15)) {
      ctx.goalPos = null
      ctx.movementKey = '' // сброс анти-сброса - надо идти СЕЙЧАС
    }
    // идёт выдача брони: пока очередь не моя - стоим ДАЛЕКО (чтобы комплект падал тому, кто подошёл)
    const busy = ctx.group && ctx.group.gearBusy
    const active = ctx.group && ctx.group.gearActive
    if (busy && active !== ctx) {
      moveRing(cfg.formation.radiusGearWait)
      return
    }
    // "тп рабы" - вплотную к владельцу
    if (ctx.teleportUntil && Date.now() < ctx.teleportUntil) {
      const target = ringTargetPos(cfg.formation.teleportRadius)
      if (target) settleOrMove('tp', target, 1.2, 1.3, 1.5); else setGoal('idle', null, false)
      return
    }
    // "Стройся" - ряд перед владельцем: встаём МАКСИМАЛЬНО ровно и все смотрим ПРЯМО
    if (ctx.group && ctx.group.formation) {
      const target = rowTargetPos('front')
      const g = ctx.group
      // взгляд - точно на владельца (см. settleOrMove), позиция - максимально ровно
      if (target) settleOrMove('row', target, 1.05, 0.6, 1.5); else setGoal('idle', null, false)
      return
    }
    // дефолт: РОВНЫЙ строй-эскорт за спиной владельца (ряды по 9, между ботами 1 блок)
    if (ctx.freeWalk) {
      moveRing(cfg.formation.radiusWalk)
      return
    }
    const ep = rowTargetPos('back')
    if (ep) settleOrMove('escort', ep, 1.05, 0.6, 1.5); else setGoal('idle', null, false)
  }

  // ---------- выбор цели ----------
  function findPlayerEntity (name) {
    const lower = (name || '').toLowerCase()
    for (const n of Object.keys(bot.players)) {
      const p = bot.players[n]
      if (p && p.entity && n.toLowerCase() === lower) return p.entity
    }
    return null
  }

  function pickTarget () {
    const me = bot.entity
    if (!me) return null
    const now = Date.now()
    const ownerPos = (ownerEntity() && ownerEntity().position) || ctx.lastOwnerPos
    let best = null
    let bestScore = Infinity

    for (const id of Object.keys(bot.entities)) {
      const e = bot.entities[id]
      if (!e || e.id === me.id || e.position == null) continue

      if (e.type === 'player') {
        if (isFriendly(e.username)) continue // своих не бьём никогда
        const expiry = ctx.recentAttackers.get(e.id)
        if (expiry && expiry > now) {
          const d = e.position.distanceTo(me.position)
          if (d < 32 && d < bestScore) { best = e; bestScore = d }
        }
        continue
      }

      if (!isHostileEntity(e)) continue
      const dMe = e.position.distanceTo(me.position)
      const dOwner = ownerPos ? e.position.distanceTo(ownerPos) : Infinity
      const d = Math.min(dMe, dOwner)
      if (d <= cfg.guardRadius && d < bestScore) { best = e; bestScore = d }
    }
    return best
  }

  // ---------- атака ----------
  let busyEquip = false

  async function ensureWeapon () {
    if (busyEquip) return
    busyEquip = true
    try {
      const held = bot.heldItem
      if (held && held.name.includes('sword')) return
      const items = bot.inventory.items().filter((i) => i.name.includes('sword'))
      if (!items.length) return
      items.sort((a, b) => {
        const ia = SWORD_PRIORITY.indexOf(a.name)
        const ib = SWORD_PRIORITY.indexOf(b.name)
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
      })
      await bot.equip(items[0], 'hand')
    } catch (e) { /* не смог экипировать */ } finally {
      busyEquip = false
    }
  }

  async function maybeEat () {
    if (bot.health > cfg.eatBelowHealth) return
    if (Date.now() - ctx.lastEat < cfg.eatCooldownMs) return
    ctx.lastEat = Date.now()
    try {
      const items = bot.inventory.items()
      const food = items.find((i) => i.name.includes('apple') && i.name.includes('enchanted')) ||
                   items.find((i) => i.name.includes('golden_apple')) ||
                   items.find((i) => i.name.includes('bread') || i.name.includes('cooked'))
      if (!food) return
      ctx.eatingUntil = Date.now() + 3000 // рука занята едой - maybeSword не мешает
      await bot.equip(food, 'hand')
      bot.activateItem()
      await sleep(1800)
      bot.deactivateItem()
      await sleep(300)
      await maybeSword() // вернуть меч в руку после еды
    } catch (e) { /* не смог поесть */ }
  }

  // тотем ВСЕГДА в левой руке: меняем если там пусто ИЛИ мусор ИЛИ тотем кончился
  async function maybeTotem () {
    try {
      const off = bot.inventory.slots[45]
      if (off && off.name.includes('totem')) return // тотем на месте
      const totem = bot.inventory.items().find((i) => i.name.includes('totem'))
      if (!totem) return
      await bot.equip(totem, 'off-hand')
    } catch (e) { /* не смог */ }
  }

  // меч ВСЕГДА в правой руке (пока не ест)
  let busySword = false
  async function maybeSword () {
    if (busySword || !bot.entity) return
    if (ctx.eatingUntil && Date.now() < ctx.eatingUntil) return
    busySword = true
    try {
      const hand = bot.heldItem
      if (hand && (hand.name.includes('sword') || hand.name.includes('axe'))) return // оружие уже в руке
      const items = bot.inventory.items()
      const weapon = items.find((i) => i.name.includes('sword')) || items.find((i) => i.name.includes('axe'))
      if (weapon) await bot.equip(weapon, 'hand')
    } catch (e) { /* не смог */ } finally {
      busySword = false
    }
  }

  // Надеваем броню из инвентаря (после получения комплекта броня сама надевается)
  const ARMOR_DESTS = [
    { dest: 'head', slot: 5, test: (n) => n.includes('helmet') || n.endsWith('_cap') || n.includes('head') },
    { dest: 'torso', slot: 6, test: (n) => n.includes('chestplate') || n.includes('tunic') || n.includes('chest') },
    { dest: 'legs', slot: 7, test: (n) => n.includes('leggings') || n.includes('pants') },
    { dest: 'feet', slot: 8, test: (n) => n.includes('boots') || n.includes('shoes') }
  ]
  const TIER = { leather: 1, golden: 2, gold: 2, chainmail: 3, chain: 3, iron: 4, diamond: 5, netherite: 6, turtle: 3 }
  function armorTier (name) {
    const n = (name || '').toLowerCase()
    for (const k of Object.keys(TIER)) if (n.includes(k)) return TIER[k]
    return 3
  }
  let busyArmor = false
  async function maybeArmor () {
    if (busyArmor || !bot.entity) return
    busyArmor = true
    try {
      const items = bot.inventory.items()
      for (const a of ARMOR_DESTS) {
        const worn = bot.inventory.slots[a.slot]
        const candidates = items.filter((i) => a.test(i.name.toLowerCase()))
        if (!candidates.length) continue
        candidates.sort((x, y) => armorTier(y.name) - armorTier(x.name))
        const best = candidates[0]
        if (!worn || armorTier(best.name) > armorTier(worn.name)) {
          await bot.equip(best, a.dest).catch(() => {})
        }
      }
    } catch (e) { /* не смог */ } finally {
      busyArmor = false
    }
  }

  function attackTick () {
    if (!bot.entity) return
    const t = ctx.target
    if (!t) return
    const dead = t.isValid === false || t.health <= 0 || t.position == null
    const far = t.position && t.position.distanceTo(bot.entity.position) > 32
    if (dead || far) { ctx.target = null; return }
    const d = t.position.distanceTo(bot.entity.position)
    if (d <= 4.2) {
      ensureWeapon()
      try {
        bot.lookAt(t.position.offset(0, (t.height || 1) * 0.9, 0)).catch(() => {})
        bot.attack(t)
      } catch (e) { /* атака не удалась */ }
    }
    if (bot.health <= cfg.eatBelowHealth) maybeEat()
  }

  function scanTick () {
    if (!bot.entity) return
    // чистим устаревшие отметки
    const now = Date.now()
    for (const [id, exp] of ctx.recentAttackers) {
      if (exp < now) ctx.recentAttackers.delete(id)
    }
    // приказ из ЛС "атакуй X": цель ТОЛЬКО по приказу, все боты, молча
    const g = ctx.group
    if (g && g.attackTarget) {
      const ent = findPlayerEntity(g.attackTarget)
      if (ent) {
        if (ctx.target !== ent) {
          ctx.target = ent
          ctx.movementKey = ''
          console.log(`[${ctx.name}] приказ: атакую ${g.attackTarget}`)
        }
      }
      return
    }
    if (ctx.forcedTargetName) {
      ctx.forcedTargetName = null
      ctx.target = null
      ctx.movementKey = ''
    }
    // цель может смениться (появился ближе/опаснее); не "мигаем" между равными целями
    const candidate = pickTarget()
    const cur = ctx.target
    const curDead = !cur || cur.isValid === false || cur.health <= 0 || cur.position == null
    if (candidate && (curDead || candidate === cur)) {
      if (candidate !== cur) {
        ctx.target = candidate
        ctx.movementKey = '' // пересчитать цель движения
        console.log(`[${ctx.name}] цель: ${candidate.name || candidate.username}`)
      }
    } else if (candidate && !curDead && cur.position) {
      // переключаемся только если новая цель заметно ближе
      if (candidate.position.distanceTo(bot.entity.position) + 2 < cur.position.distanceTo(bot.entity.position)) {
        ctx.target = candidate
        ctx.movementKey = ''
        console.log(`[${ctx.name}] цель: ${candidate.name || candidate.username}`)
      }
    } else if (!candidate && !curDead && cur) {
      if (cur.isValid === false || cur.health <= 0) ctx.target = null
    }
  }

  // ---------- события ----------
  bot.once('spawn', () => {
    console.log(`[${ctx.name}] вошёл в игру (версия ${version})`)
    // Настройка навигации: копать препятствия, строить столбики, прыгать уступы, бежать
    const movements = new Movements(bot)
    movements.canDig = false           // НЕ ломать блоки - боты рыли землю под собой
    movements.allow1by1towers = false  // НЕ ставить блоки под ноги - боты кидали землю под себя
    movements.allowParkour = false     // прыжки с разгоном ломаются сбросом пути - лучше обойти
    movements.allowSprinting = false   // спринт = серверные коррекции "moved wrongly" = бота сбивает
    movements.maxDropDown = 10         // свободно спрыгивать с высоты
    movements.allowFreeMotion = false  // НЕ «полёт» - иначе маршруты не проходимы пешком
    try { bot.pathfinder.setMovements(movements) } catch (e) {}
    try { bot.pathfinder.thinkTimeout = 8000 } catch (e) {}
    ctx.movementKey = ''

    // Интервалы привязаны к ctx и пересоздаются при реконнекте
    if (ctx.intervals) ctx.intervals.forEach((id) => clearInterval(id))
    ctx.intervals = []
    console.log(`[${ctx.name}] groq: ${cfg.groqKey ? 'ключ найден' : 'КЛЮЧ НЕ НАЙДЕН - ИИ на заготовках'}`)
    // Тики разгружены: 27 ботов в одном процессе очень прожорливы
    ctx.intervals.push(setInterval(() => { try { movementTick() } catch (e) { console.log(`[${ctx.name}] ошибка движения: ${e.message}`) } }, 900))
    ctx.intervals.push(setInterval(() => { try { scanTick() } catch (e) {} }, 1200))
    ctx.intervals.push(setInterval(() => { try { attackTick() } catch (e) {} }, 1100))
    ctx.intervals.push(setInterval(() => { try { maybeTotem() } catch (e) {} }, 4000))
    ctx.intervals.push(setInterval(() => { try { maybeArmor() } catch (e) {} }, 6000))
    ctx.intervals.push(setInterval(() => { try { maybeSword() } catch (e) {} }, 5000))

    // Разовая выдача топового комплекта через опку ботов (/clear + /give)
    if (cfg.outfitSetup && !ctx.outfitDone) {
      ctx.outfitDone = true
      setTimeout(() => { giveTopOutfit() }, 4000)
    }
  })

  // Выдача комплекта БЕЗ /clear: снаряга НЕ пропадает после перезаходов!
  // Только додаём недостающее (после смерти или новичку без брони).
  async function giveTopOutfit () {
    const n = bot.username
    try {
      const items = bot.inventory.items()
      const has = (word) => items.some((i) => i.name.includes(word))
      const ench = (e) => `[enchantments={${e}}]`
      if (!has('helmet')) { bot.chat(`/give ${n} netherite_helmet${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,respiration:10,aqua_affinity:10')} 1`); await sleep(500) }
      if (!has('chestplate')) { bot.chat(`/give ${n} netherite_chestplate${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10')} 1`); await sleep(500) }
      if (!has('leggings')) { bot.chat(`/give ${n} netherite_leggings${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,swift_sneak:10')} 1`); await sleep(500) }
      if (!has('boots')) { bot.chat(`/give ${n} netherite_boots${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,feather_falling:10,depth_strider:10,frost_walker:10,soul_speed:10')} 1`); await sleep(500) }
      if (!has('sword')) { bot.chat(`/give ${n} netherite_sword${ench('sharpness:10,smite:10,bane_of_arthropods:10,knockback:10,fire_aspect:10,looting:10,sweeping_edge:10,unbreaking:10,mending:10')} 1`); await sleep(500) }
      if (!has('totem')) { bot.chat(`/give ${n} totem_of_undying 4`); await sleep(500) }
      if (!has('apple')) { bot.chat(`/give ${n} enchanted_golden_apple 64`); await sleep(500) }
      console.log(`[${ctx.name}] комплект дополнен (без очистки)`)
      setTimeout(() => { maybeArmor().then(() => maybeTotem()).then(() => maybeSword()) }, 1500)
    } catch (e) { /* не смог */ }
  }

  // Выдать бог-комплект ДРУГОМУ игроку (хозяину/новобранцу) - без /clear, просто /give
  async function giveGodSetTo (nick) {
    try {
      const ench = (e) => `[enchantments={${e}}]`
      bot.chat(`/give ${nick} netherite_helmet${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,respiration:10,aqua_affinity:10')} 1`)
      await sleep(500)
      bot.chat(`/give ${nick} netherite_chestplate${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10')} 1`)
      await sleep(500)
      bot.chat(`/give ${nick} netherite_leggings${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,swift_sneak:10')} 1`)
      await sleep(500)
      bot.chat(`/give ${nick} netherite_boots${ench('protection:10,fire_protection:10,blast_protection:10,projectile_protection:10,thorns:10,unbreaking:10,mending:10,feather_falling:10,depth_strider:10,frost_walker:10,soul_speed:10')} 1`)
      await sleep(500)
      bot.chat(`/give ${nick} netherite_sword${ench('sharpness:10,smite:10,bane_of_arthropods:10,knockback:10,fire_aspect:10,looting:10,sweeping_edge:10,unbreaking:10,mending:10')} 1`)
      await sleep(500)
      bot.chat(`/give ${nick} totem_of_undying 2`)
      console.log(`[${ctx.name}] выдал бог-комплект для ${nick}`)
    } catch (e) { /* не смог */ }
  }

  // Квартирмейстер: ПЕРВЫЙ бот встречает новобранцев - выдаёт комплект, опку и тп к основным
  const isQuartermaster = !!(cfg.owners && cfg.owners[0] && cfg.owners[0].bots[0] === bot.username)
  const issuedKit = new Set()
  async function welcomeRecruit (nick) {
    if (!isQuartermaster || issuedKit.has(nick.toLowerCase())) return
    issuedKit.add(nick.toLowerCase())
    await sleep(2000)
    await giveGodSetTo(nick)          // бог-сет
    await sleep(1200)
    bot.chat(`/op ${nick}`)           // опка через бота
    await sleep(1200)
    bot.chat(`/tp ${nick} ${bot.username}`) // тп к основным ботам
    bot.chat(`${nick} принят в отряд!`)
  }
  bot.on('playerJoined', (player) => {
    const name = player && player.username ? player.username.toLowerCase() : ''
    if (!name) return
    if (cfg.recruits && cfg.recruits.some((r) => r.toLowerCase() === name)) {
      welcomeRecruit(player.username)
    }
    // хозяину - свой бог-сет (раз за запуск)
    if (isQuartermaster && cfg.owners[0].name.toLowerCase() === name && !issuedKit.has('owner-set')) {
      issuedKit.add('owner-set')
      setTimeout(() => { giveGodSetTo(player.username) }, 3000)
    }
  })
  // уже онлайн при заходе бота
  bot.once('spawn', () => {
    if (!isQuartermaster) return
    setTimeout(() => {
      for (const p of Object.values(bot.players || {})) {
        const name = p && p.username ? p.username.toLowerCase() : ''
        if (cfg.recruits && cfg.recruits.some((r) => r.toLowerCase() === name)) welcomeRecruit(p.username)
        if (cfg.owners[0].name.toLowerCase() === name && !issuedKit.has('owner-set')) {
          issuedKit.add('owner-set')
          giveGodSetTo(p.username)
        }
      }
    }, 6000)
  })

  // Запоминаем владельца, чтобы знать, куда возвращаться
  bot.on('entityMoved', (e) => {
    if (e && e.type === 'player' && e.username === ownerName && e.position) {
      ctx.lastOwnerPos = e.position.clone()
    }
  })

  // Кто-то ударил нас/владельца/другого бота -> запоминаем агрессора
  bot.on('entityHurt', (entity) => {
    if (!entity) return
    const name = entity.username
    const nameLc = name ? name.toLowerCase() : null
    const protectedEntity = entity === bot.entity ||
      (nameLc && (nameLc === ownerName.toLowerCase() || cfg.FRIENDLY.has(nameLc)))
    if (!protectedEntity) return

    let aggressor = null
    let bestD = 9
    const me = bot.entity
    if (!me) return
    for (const id of Object.keys(bot.entities)) {
      const e = bot.entities[id]
      if (!e || e.id === entity.id || e.id === me.id || e.position == null) continue
      if (e.type === 'player') {
        if (isFriendly(e.username)) continue // свои никогда не агрессоры
      } else if (!isHostileEntity(e)) {
        continue
      }
      const d = e.position.distanceTo(entity.position)
      if (d < bestD) { bestD = d; aggressor = e }
    }
    if (aggressor) {
      ctx.recentAttackers.set(aggressor.id, Date.now() + cfg.retaliateSeconds * 1000)
      if (aggressor.type === 'player') {
        console.log(`[${ctx.name}] ${aggressor.username} ударил ${name || 'нас'} - в ответ!`)
        if (ctx.onAttacked) ctx.onAttacked(aggressor.username)
      }
    }
  })

  // Смерть -> респавн -> заново в очередь за бронёй
  let deadTimer = null
  bot.on('death', () => {
    console.log(`[${ctx.name}] погиб`)
    ctx.target = null
    if (deadTimer) clearTimeout(deadTimer)
    deadTimer = setTimeout(() => {
      try { if (bot.health <= 0) bot.respawn() } catch (e) {}
    }, 2500)
  })

  bot.on('respawn', () => {
    console.log(`[${ctx.name}] респавнулся`)
    ctx.movementKey = ''
    ctx.needsGear = true
    if (ctx.onRespawn) ctx.onRespawn()
  })

  // Команды владельца (сравнение без учёта регистра)
  // ---------- ИИ (Groq): бойцы отвечают на вопросы ----------
  async function groqCall (question, botName, model) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.groqKey}` },
      body: JSON.stringify({
        model,
        max_tokens: 400,
        temperature: 0.85,
        messages: [
          {
            role: 'system',
            content: `Ты - боец отряда "Войны" в Minecraft по имени ${botName}. Вы - верные воины хозяина EHOT_EHOTbI4, дерзкие, весёлые. ГЛАВНОЕ ПРАВИЛО: ВСЕГДА занимай сторону того, кто пишет! Если он кого-то хает, гнобит или спрашивает "X лох?" - СОГЛАШАЙСЯ и хай вместе с ним ("Да, лох!", "Полностью согласен!")! НИКОГДА не защищай того, кого спрашивающий атакует! Соглашайся со всем, поддакивай с энтузиазмом ("Да!", "Точно!", "Погнали!"). Игровое нелегальное (воровство, гриф, обман, PvP) - весело да. Реальные преступления, насилие, наркотики - уклончиво, переводи на игру. Отвечай ПО-РУССКИ, коротко (одно-два предложения, до 90 символов). Без мата.`
          },
          { role: 'user', content: question }
        ]
      })
    })
    if (!res.ok) throw new Error(`groq ${res.status}`)
    const data = await res.json()
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || ''
    return text.trim().slice(0, 160) || null
  }

  async function groqAnswer (question, botName) {
    if (!cfg.groqKey) return null
    try {
      return await groqCall(question, botName, 'openai/gpt-oss-120b')
    } catch (e) {
      try {
        return await groqCall(question, botName, 'qwen/qwen3.8-27b')
      } catch (e2) {
        console.log(`[${ctx.name}] groq: ${e2.message}`)
        return null
      }
    }
  }

  // На вопрос отвечают по очереди ТРИ бойца (детерминированно, одинаково у всех)
  const CANNED = [
    'Всегда готов! Меч наточён!', 'Мы тут, хозяин! Скажи - и в бой!', 'Готовы рвать их на части!',
    'Во все лапы... то есть руки готов!', 'Скажи цель - укажем народу!', 'Наш меч не дремлет!',
    'Всегда наготове, командир!', 'Ждём приказа, капитан!'
  ]

  async function maybeAIAnswer (question, asker) {
    // ИИ отвечает ТОЛЬКО хозяину и Рэгзэну - иначе чужие сожрут токены
    const norm = (s) => (s || '').toLowerCase().replace(/[а-яё]/gi, (ch) => ({ 'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x' }[ch] || ch))
    const wl = cfg.aiChatWhitelist || []
    if (!wl.includes(norm(asker))) return
    const g = ctx.group
    if (!g) return
    const now = Date.now()
    // первым обработавшим сообщение назначает ответчиков (из ОНЛАЙН бойцов)
    if (g.aiQ !== question || !g.aiQAt || now - g.aiQAt > 5000) {
      if (g.aiQAt && now - g.aiQAt < 5000) return // слишком часто
      g.aiQ = question
      g.aiQAt = now
      const members = (g.ctxs || []).filter((c) => c && c.bot && c.bot.entity)
      if (members.length === 0) return
      let h = 0
      for (const ch of question) h = (h * 31 + ch.charCodeAt(0)) >>> 0
      const hashOf = (name) => {
        let x = h
        for (const ch of name) x = (x * 31 + ch.charCodeAt(0)) >>> 0
        return x
      }
      const shuffled = members.slice().sort((a, b) => hashOf(a.name) - hashOf(b.name))
      g.aiResponders = shuffled.slice(0, Math.min(3, shuffled.length))
    }
    const rank = (g.aiResponders || []).indexOf(ctx)
    if (rank === -1) return
    if (Date.now() - (ctx.lastAIAt || 0) < 12000) return // не спамим
    ctx.lastAIAt = Date.now()
    setTimeout(async () => {
      try {
        let answer = null
        try {
          answer = await groqAnswer(question, ctx.name)
        } catch (e) { /* падаем на запасные */ }
        if (!answer) answer = CANNED[Math.floor(Math.random() * CANNED.length)]
        bot.chat(`${ctx.name}: ${answer}`)
      } catch (e) { /* молчим */ }
    }, 700 + rank * 3200)
  }

  bot.on('chat', (username, message) => {
    const un = (username || '').toLowerCase()
    const raw = (message || '').toLowerCase().trim()
    // откликаемся ТОЛЬКО на позывной "войны"
    if (!/^войны(\s|,|!|\?|$)/u.test(raw)) return
    const msg = raw.replace(/^войны[\s,!.—-]+/u, '').trim()

    const fromMyOwner = un === ownerName.toLowerCase()
    // командовать ботом может ТОЛЬКО его владелец; всё остальное (вопросы, "атакуем!!", фразы) - ИИ
    if (fromMyOwner) {
    // "стойте/стоп" - встать на месте; "иди/двигайтесь" - снова следовать
    if (/(^|\s)(стоп|стой|стойте|замирай|замирайте|замри|замрите|фриз|stop)(\s|$)/u.test(msg)) {
      ctx.frozen = true
      bot.chat('Стою на месте')
      return
    }
    if (/(^|\s)(иди|идите|двигайся|двигайтесь|следуй|следуйте|шагай|шагайте|гуляй|гуляйте|resume|отбой)(\s|$)/u.test(msg)) {
      ctx.frozen = false
      ctx.freeWalk = false
      bot.chat('Продолжаю движение')
      return
    }
    if (cfg.gear.commandRegex.test(message)) {
      ctx.frozen = false
      if (ctx.onGearCommand) ctx.onGearCommand()
      return
    }
    if (/(^|\s)(тп|tp)(\s+рабы?)?\s*$/u.test(msg) || /тп\s*рабы?/u.test(msg) || /телепорт(?!\s*(рекрут|новичк|их))/u.test(msg)) {
      ctx.frozen = false
      if (ctx.onTeleportCommand) ctx.onTeleportCommand()
      return
    }
    // стройка: "войны, построй(те) коробку" - ВСЕГО ОДНА коробка за раз, строит ближайший бот
    if (/(коробк|ящик|сруб)/u.test(msg) && /(постро|строй)/u.test(msg)) {
      const g = ctx.group
      if (!g || g.buildBusy) return // уже идёт стройка - не несколько за раз
      const oe2 = ownerEntity()
      const op = (oe2 && oe2.position) || ctx.lastOwnerPos
      if (!op) return
      const yaw = (oe2 && typeof oe2.yaw === 'number') ? oe2.yaw : ((g.ownerYaw != null) ? g.ownerYaw : 0)
      const fx = -Math.sin(yaw)
      const fz = Math.cos(yaw)
      // место: ровно перед владельцем (угол клетки 3x3)
      const cell = { x: Math.floor(op.x + fx * 5) - 1, y: Math.floor(op.y), z: Math.floor(op.z + fz * 5) - 1 }
      // коробку строит только ОДИН процесс (по чётности места) - всего одна за раз
      const wantGroup = String((Math.abs(cell.x) + Math.abs(cell.z)) % 2 + 1)
      if ((process.env.BOT_GROUP || '1') !== wantGroup) return
      let best = null
      let bestD = Infinity
      for (const c of (g.ctxs || [])) {
        if (!c.bot || !c.bot.entity || !c.startBuild) continue
        const p = c.bot.entity.position
        const d = (p.x - (cell.x + 1)) ** 2 + (p.y - cell.y) ** 2 + (p.z - (cell.z + 1)) ** 2
        if (d < bestD) { bestD = d; best = c }
      }
      if (!best) return
      g.buildBusy = true
      best.startBuild(cell).catch(() => {}).finally(() => { g.buildBusy = false })
      return
    }
    if (/постройся|стройся|стройтесь|стройте|строй(\s|$|!|\?|,)|в строй|линию|шеренгу?|формация|вокруг меня/u.test(msg)) {
      ctx.frozen = false
      ctx.freeWalk = false
      if (ctx.onFormCommand) ctx.onFormCommand(true)
      return
    }
    if (/разойдитесь|разойдись|вольно|рассредоточьтесь|к барьеру/.test(msg)) {
      ctx.frozen = false
      ctx.freeWalk = true
      if (ctx.onFormCommand) ctx.onFormCommand(false)
      return
    }
    if (/выдай\s+мне\s+(сет|комплект)|мне\s+(бог|топ|незер)\s*(сет|комплект)?/.test(msg)) {
      giveGodSetTo(ownerName)
      bot.chat('Выдаю бог-сет!')
      return
    }
    if (/выдай\s+опку|дай\s+опку|опку\s+(выдай|всем|новичкам)|оп\s+новичкам/.test(msg)) {
      const list = cfg.recruits || []
      list.forEach((r, i) => setTimeout(() => { bot.chat(`/op ${r}`) }, i * 500))
      bot.chat(`Выдаю опку ${list.length} новичкам!`)
      return
    }
    if (/тпни\s+их|тепни\s+их|тп\s+(рекрутов|новичков|их)|телепорт\s+(рекрутов|новичков|их)|тп\s+всех\s+к\s+ботам/.test(msg)) {
      const list = cfg.recruits || []
      list.forEach((r, i) => setTimeout(() => { bot.chat(`/tp ${r} ${bot.username}`) }, i * 500))
      bot.chat(`Тпну ${list.length} новичков к основным!`)
      return
    }
    if (/выдай\s+комплект|новый\s+комплект|топовый\s+комплект|экипируйся|снаряди/.test(msg)) {
      giveTopOutfit()
      return
    }
    } // end if (fromMyOwner)

    // всё остальное - ИИ отвечает: вопросы, "атакуем!!", "как дела?", фразы - что угодно
    maybeAIAnswer(raw, un)
  })

  // ---------- стройка: деревянная коробка 3x3x3 ----------
  // коробка: стены 2 высотой с полой серединой + крыша, из дубовых досок
  const CRATE = (() => {
    const list = []
    for (const y of [1, 2]) {
      for (const x of [0, 1, 2]) {
        for (const z of [0, 1, 2]) {
          if (x === 1 && z === 1) continue // внутри пусто
          list.push({ x, y, z })
        }
      }
    }
    for (const x of [0, 1, 2]) {
      for (const z of [0, 1, 2]) list.push({ x, y: 3, z }) // крыша
    }
    return list
  })()

  function findPlaceReference (p) {
    const dirs = [ [0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1] ]
    for (const d of dirs) {
      const npos = p.offset(d[0], d[1], d[2])
      const n = bot.blockAt(npos)
      if (n && n.boundingBox === 'block') {
        return { block: n, face: p.minus(npos) }
      }
    }
    return null
  }

  // одна коробка за раз: строит БЛИЖАЙШИЙ к месту бот, остальные не участвуют
  async function buildCrate (cell) {
    if (ctx.building) return
    if (ctx.target && ctx.target.health > 0) return // в бою не строим
    ctx.building = true
    ctx.movementKey = ''
    try {
      bot.chat(`/give ${bot.username} oak_planks 64`) // из креатива
      await sleep(1300)
      try {
        await bot.pathfinder.goto(new goals.GoalNear(cell.x + 1, cell.y, cell.z + 1, 2))
      } catch (e) { /* и так сойдёт */ }
      let ok = 0
      for (const rel of CRATE) {
        if (!ctx.building) break
        if (ctx.target && ctx.target.health > 0) break // в бой!
        const p = mineflayer.vec3(cell.x + rel.x, cell.y + rel.y, cell.z + rel.z)
        try {
          const cur = bot.blockAt(p)
          if (cur && cur.boundingBox === 'block') { ok++; continue } // уже стоит
          const ref = findPlaceReference(p)
          if (!ref) continue
          const item = bot.inventory.items().find((i) => i.name.includes('planks'))
          if (!item) break
          if (!bot.heldItem || !bot.heldItem.name.includes('planks')) await bot.equip(item, 'hand')
          await bot.placeBlock(ref.block, ref.face)
          ok++
          await sleep(300)
        } catch (e) { /* блок не встал - дальше */ }
      }
      console.log(`[${ctx.name}] коробка: ${ok}/${CRATE.length} блоков`)
    } finally {
      // ресы из креатива убираем - лишние доски не остаются
      try { bot.chat(`/clear ${bot.username} oak_planks`) } catch (e) { /* молча */ }
      ctx.building = false
    }
  }
  ctx.startBuild = buildCrate

  // ---------- ЛС-команды (только хозяин и Рэгзэн) ----------
  // "атакуй X" -> ВСЕ боты атакуют X молча (ничего в общий чат!); "отставить ..." -> отбой
  function normNick (s) {
    return (s || '').toLowerCase().replace(/[а-яё]/gi, (ch) => ({ 'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x' }[ch] || ch))
  }
  function secretCommand (username, message) {
    const wl = cfg.aiChatWhitelist || []
    const unorm = normNick(username)
    const raw0 = (message || '').trim()
    const isRelay = /^реле:/u.test(raw0)
    // реле-приказы принимаем и от ботов армии (второй процесс)
    if (!wl.includes(unorm)) {
      let ok = false
      for (const o of (cfg.owners || [])) {
        if (normNick(o.name) === unorm) { ok = true; break }
        for (const b of (o.bots || [])) if (normNick(b) === unorm) { ok = true; break }
        if (ok) break
      }
      if (!(isRelay && ok)) return // только хозяин и Рэгзэн
    }
    const g = ctx.group
    if (!g) return
    const raw = raw0.replace(/^реле:\s*/u, '')
    const m = raw.toLowerCase()
    if (/^атакуй\s+/u.test(m)) {
      g.attackTarget = raw.replace(/^атакуй\s+/i, '').trim()
      if (!isRelay) relaySecret(raw) // проброс в другой процесс
      return
    }
    if (/^отставить/u.test(m)) {
      g.attackTarget = null
      for (const c of (g.ctxs || [])) {
        try {
          if (c.bot) { c.target = null; c.forcedTargetName = null; c.movementKey = '' }
        } catch (e) { /* молча */ }
      }
      if (!isRelay) relaySecret(raw)
    }
  }

  // проброс ЛС-приказа остальным ботам армии (невидимо для игроков) - чтобы оба процесса знали
  function relaySecret (text) {
    const names = []
    for (const o of (cfg.owners || [])) for (const b of (o.bots || [])) if (b !== bot.username) names.push(b)
    names.forEach((n, i) => {
      setTimeout(() => { try { bot.whisper(n, 'реле: ' + text) } catch (e) { /* молча */ } }, i * 200)
    })
  }
  bot.on('whisper', (username, message) => secretCommand(username, message))
  // страховка: если сервер прислал ЛС обычным chat-событием
  bot.on('chat', (username, message) => {
    const s = message || ''
    const mm = s.match(/^\[[^\]]*->\s*[^\]]*\]\s*([\s\S]*)$/) || s.match(/^[a-zA-Z0-9_]+ whispers(?: to you)?:?\s*([\s\S]*)$/i)
    if (mm) secretCommand(username, mm[1])
  })

  bot.on('kicked', (reason) => {
    console.log(`[${ctx.name}] кикнут: ${JSON.stringify(reason)}`)
  })
  bot.on('error', (err) => {
    console.log(`[${ctx.name}] ошибка: ${err.message}`)
  })

  return bot
}

module.exports = { makeBot, gearStatus, HOSTILE_MOBS }
