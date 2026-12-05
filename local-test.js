'use strict'
// Локальный тест новой формации (не для GitHub Actions)
process.env.MC_HOST = '127.0.0.1'
process.env.MC_PORT = '25565'
process.env.RUN_MINUTES = '8'
const cfg = require('./config')
cfg.gear.timeoutSeconds = 35
require('./index')
