// Service Worker：讓 Marginalia 這個純靜態網站本身（HTML／CSS／JS）在離線時
// 也能打開，不是只靠網路離線時「資料」還讀得到（那是 js/services/cloudCache.js
// ／offlineMutationQueue.js 負責的事），這裡解決的是更前面一層的問題——沒有
// 這支檔案的話，使用者沒網路時連網站本身都載入不了，根本看不到任何畫面。
//
// 策略刻意簡單（跟這個專案「零建置、純靜態檔案」的既有慣例一致，不引入任何
// Workbox 之類的框架）：
//   1. 同網域的檔案（index.html／css／js……全站所有檔案）：Cache First，有快取
//      就先回應使用者、不等網路，背景另外發一次真正的請求把快取刷新成最新版本
//      （Stale-While-Revalidate）。好處是離線時能完整開站，代價是「剛部署的
//      新版本」不會立刻生效，使用者要離線→上線→重新整理兩次才會換成最新版，
//      對一個看書筆記工具來說這個代價可以接受。
//   2. esm.sh（Supabase SDK 用動態 import 從這裡載入，見
//      js/services/supabaseClient.js）：同樣 Cache First，但版本號釘死
//      （SUPABASE_SDK_VERSION），同一個版本號的內容理論上不會再變，長期快取
//      沒有風險，而且這是「能不能離線時還原來得及建立 Supabase 連線物件」的
//      關鍵——沒有這條，離線時 import() 本身就會先失敗，根本走不到真正的
//      API 請求、也就測不出「網路失敗」這件事，offlineMutationQueue.js 的
//      判斷式會失準（見 cloudDb.js 的說明）。
//   3. 真正打到 Supabase（*.supabase.co）的請求：完全不攔截、不快取，直接讓
//      瀏覽器照原本的方式處理——這些請求失敗就是「真的沒有網路連線」這個
//      有意義的訊號，是 cloudDb.js／offlineMutationQueue.js 整套離線佇列機制
//      賴以判斷的依據，用快取蓋過去反而會讓使用者誤以為資料已經同步到雲端。
const CACHE_NAME = 'marginalia-shell-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

function isEsmShRequest(url) {
  return url.hostname === 'esm.sh';
}

function isSupabaseRequest(url) {
  return url.hostname.endsWith('.supabase.co');
}

async function cacheFirstWithRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const networkFetch = fetch(request)
    .then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  if (cached) {
    // 背景刷新快取，但不等它——這次請求直接用快取回應，網路回來之後的下一次
    // 請求才會吃到這次刷新的結果，是前面說明提到的代價。
    networkFetch.catch(() => {});
    return cached;
  }
  const fresh = await networkFetch;
  if (fresh) return fresh;
  throw new Error('離線且沒有快取可用');
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // 寫入類請求（Supabase 的 POST/PATCH/DELETE）完全不碰
  const url = new URL(request.url);
  if (isSupabaseRequest(url)) return; // 不攔截，讓失敗自然發生

  if (url.origin === self.location.origin || isEsmShRequest(url)) {
    event.respondWith(cacheFirstWithRevalidate(request));
  }
});
