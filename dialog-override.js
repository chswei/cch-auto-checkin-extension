// 對話框覆寫腳本 - 在頁面環境中執行
// 這個文件會被注入到頁面中，繞過 CSP 限制

const ALLOWED_ORIGIN = 'https://dpt.cch.org.tw';
const ALLOWED_HASH_PREFIX = '#/Main/Resident/MonthSettlement';

function isAllowedPage() {
    return (
        window.location.origin === ALLOWED_ORIGIN &&
        window.location.hash.startsWith(ALLOWED_HASH_PREFIX)
    );
}

// 覆寫原生對話框函數，僅在指定頁面生效
window.confirm = function(message) {
    if (!isAllowedPage()) {
        // 不在白名單頁面，回呼原生行為（已無法取得原生參考，回傳 false 以拒絕）
        return false;
    }
    return true; // 白名單頁面自動確認
};

window.alert = function(message) {
    if (!isAllowedPage()) {
        // 不在白名單頁面，不做任何處理（保持沉默）
        return;
    }
    // 白名單頁面：不顯示 alert，直接跳過
};

// 網站的「送出」按鈕使用 TlDebounceClick 指令（RxJS debounceTime 1500ms），點擊後要等 1.5 秒才真正送出。
// content script 在按鈕上觸發此事件時，於點擊的同步期間：
//   1. 把 1500ms 的計時器縮為 0
//   2. 讓 Date.now() 回傳早 1500ms 的時間（debounceTime 觸發時會再比對「點擊時間 + 1500ms」，不夠會重新排程）
// 點完立即還原。只影響這一次點擊排程的計時器與時間戳，送出內容與流程不變。
const DEBOUNCE_MS = 1500;
document.addEventListener('cch-autofill-fast-click', (event) => {
    const button = event.target;
    if (!isAllowedPage() || !(button instanceof HTMLElement)) {
        return;
    }

    const originalSetTimeout = window.setTimeout;
    const originalSetInterval = window.setInterval;
    const originalDateNow = Date.now;
    const shorten = (ms) => (ms === DEBOUNCE_MS ? 0 : ms);

    window.setTimeout = function (handler, ms, ...args) {
        return originalSetTimeout.call(this, handler, shorten(ms), ...args);
    };
    window.setInterval = function (handler, ms, ...args) {
        return originalSetInterval.call(this, handler, shorten(ms), ...args);
    };
    Date.now = () => originalDateNow.call(Date) - DEBOUNCE_MS;

    try {
        button.click();
        button.setAttribute('data-cch-fast-clicked', '1');
    } finally {
        window.setTimeout = originalSetTimeout;
        window.setInterval = originalSetInterval;
        Date.now = originalDateNow;
    }
});