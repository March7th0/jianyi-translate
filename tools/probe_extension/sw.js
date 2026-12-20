// Temp probe extension service worker (only used by probe_oneshot_cdp.mjs).
// 这里故意不预置任何业务逻辑：测试代码通过 CDP 的 Runtime.evaluate 在 SW 上下文里执行 fetch。
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
