'use strict'
// Запуск ботов против локального тестового сервера (не для GitHub Actions)
process.env.MC_HOST = '127.0.0.1'
process.env.MC_PORT = '25565'
process.env.RUN_MINUTES = '10'
const cfg = require('./config')
cfg.gear.timeoutSeconds = 40
cfg.loginStaggerMs = 700
cfg.reconnectDelayMs = 5000
require('./index')
