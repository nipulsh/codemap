/**
 * Mock worker that never answers (like a worker paused by a debugger or stuck
 * while loading): it stays alive but ignores every message.
 */
const { parentPort } = require('node:worker_threads');

parentPort.on('message', () => {});
setInterval(() => {}, 1 << 30);
