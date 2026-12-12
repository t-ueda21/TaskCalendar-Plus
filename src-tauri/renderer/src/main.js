/**
 * main.js — エントリーポイント
 *
 * Store を初期化(Rust側の組み込みHTTP API)してから、SPAシェル(app.html)を起動する。
 */

import * as Store from "./store.js";
import { startHeaderClock, timeToMinutes } from "./ui-utils.js";
import { applyUiColor } from "./ui-color-picker.js";
import { initAppUpdater } from "./app-updater.js";
import { mountViewTemplates } from "./view-shell.js";
import { getLocale, resolveLocale, setLocale, applyTranslations, t as translate, th as translateHtml } from './i18n.js';
import { wireOutlookLinks } from "./outlook-link.js";
import { listenForDataChanges } from "./native-changes.js";

// SPAシェル(app.html)で切替可能なビュー一覧。
const VIEW_MODULE_LOADERS = {
  calendar: () => import("./calendar.js"),
  tasks: () => import("./tasks.js"),
  ai: () => import("./ai-mode.js"),
  summary: () => import("./summary.js"),
};

const _mountedViews = new Map(); // name -> 初回importしたモジュール(再取得を避けるためキャッシュ)
let _currentView = null;

function showBootstrapError(error) {
  const message = (error && typeof error.message === "string" && error.message)
    ? error.message
    : String(error ?? "Unknown error");
  const panel = document.createElement("div");
  panel.style.margin = "16px";
  panel.style.padding = "12px";
  panel.style.border = "1px solid #ef4444";
  panel.style.borderRadius = "8px";
  panel.style.background = "#fff5f5";
  panel.style.color = "#7f1d1d";
  panel.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  panel.style.whiteSpace = "pre-wrap";
  panel.textContent = translate('ui.80648c7b67', { p0: (message) });
  document.body.prepend(panel);
}

function _viewSection(name) {
  return document.querySelector(`#viewRoot .view[data-view="${name}"]`);
}

// 対象ビューのJSモジュールを初回のみ動的importしてinit(rootEl)を呼ぶ。
// 一度マウントしたビューは非表示にするだけで、二度とinit()を呼ばない
// (Store.subscribeの永続購読・calendar.jsの現在時刻線setIntervalが
// 再マウントのたびに積み重なるのを防ぐため)。既にマウント済みのビューを
// 表示した後にactivate()を呼び、sessionStorage/URLクエリ経由で他ビュー
// での日付選択を拾い直す(initはマウント時にしか実行されないため)。
async function _mountView(name) {
  const cached = _mountedViews.get(name);
  if (cached) {
    return _viewSection(name);
  }
  const rootEl = _viewSection(name);
  if (!rootEl) return null;
  const mod = await VIEW_MODULE_LOADERS[name]();
  mod.init(rootEl);
  _mountedViews.set(name, mod);
  return rootEl;
}

// アクティブなタブの位置・幅に合わせて.navIndicator(スライドするピル背景)を
// 追従させる(「スライド」はタブ切替ボタン自体の演出を指す)。
function _positionNavIndicator(activeLink) {
  const nav = activeLink?.closest("nav.nav");
  const indicator = nav?.querySelector(".navIndicator");
  if (!indicator || !activeLink) return;
  indicator.style.transform = `translateX(${activeLink.offsetLeft}px)`;
  indicator.style.width = `${activeLink.offsetWidth}px`;
}

function _updateNavCurrent(name) {
  document.querySelectorAll("nav.nav a[data-nav-target]").forEach((a) => {
    if (a.getAttribute("data-nav-target") === name) {
      a.setAttribute("aria-current", "page");
      _positionNavIndicator(a);
    } else {
      a.removeAttribute("aria-current");
    }
  });
}

// タブ切替: 同一ドキュメント内でhidden属性を付け替えるだけなので
// 画面のちらつきは発生しない。表示切替そのものは即時に行い、
// タブ切替ボタンの背景(.navIndicator)だけがCSSトランジションでスライドする。
async function switchView(name) {
  if (!(name in VIEW_MODULE_LOADERS) || name === _currentView) return;

  const rootEl = await _mountView(name);
  if (!rootEl) return;

  document.querySelectorAll("#viewRoot .view").forEach((section) => {
    section.hidden = section.getAttribute("data-view") !== name;
  });
  _currentView = name;
  _mountedViews.get(name)?.activate?.();
  _updateNavCurrent(name);
}

function _wireShellNav() {
  document.querySelectorAll('[data-outlook-open]').forEach(button => button.addEventListener('click', () => {
    // 現在のタブで選んだ日付を引き継いで取得設定を開く。
    button.closest('.view')?.querySelector('[data-settings-btn]')?.click();
    document.querySelector('[data-settings-tab="outlook"]')?.click();
  }));
  document.querySelectorAll("a[data-nav-target]").forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      void switchView(a.getAttribute("data-nav-target"));
    });
  });

  // ウィンドウ幅変化(nav折返し等)で.navIndicatorの位置がずれないよう追従させる。
  // resizeは連続発火するためrequestAnimationFrameで間引く。
  let _resizeRaf = 0;
  window.addEventListener("resize", () => {
    if (_resizeRaf) return;
    _resizeRaf = requestAnimationFrame(() => {
      _resizeRaf = 0;
      const current = document.querySelector('nav.nav a[aria-current="page"]');
      if (current) _positionNavIndicator(current);
    });
  });
}

// ヘッダーのクイックリンク(設定のquickLinks)を描画する。
// 外部リンクのクリックはtauri-shell-bridge.jsがOSブラウザへ振り向けるため、
// target="_blank"は付けない(二重に開くのを防ぐ)。
function _renderQuickLinks() {
  const nav = document.querySelector("[data-quick-links]");
  if (!nav) return;
  const links = Store.getSettings().quickLinks ?? [];
  nav.replaceChildren(...links.map((row) => {
    const a = document.createElement("a");
    a.href = row.url;
    a.textContent = row.label;
    a.title = row.url;
    return a;
  }));
  nav.hidden = links.length === 0;
}

async function bootstrap() {
  try {
    mountViewTemplates();
    await window.tcplusUiPreferences?.ready;
    const deliverDataChanges = await listenForDataChanges(Store);
    await Store.init();
    const { osLocale } = Store.getRuntimeInfo();
    let appliedLocale;
    let applyingSettings = false;
    const syncLanguage = ({ uiLanguage }) => {
      const locale = resolveLocale(uiLanguage, osLocale);
      if (locale === appliedLocale) return;
      appliedLocale = locale;
      setLocale(locale);
      applyTranslations();
      window.__TAURI__?.core?.invoke('set_ui_language', { locale }).catch(error => {
        if (appliedLocale === locale) appliedLocale = undefined;
        console.warn('[native language]', error);
      });
    };
    const initialSettings = Store.getSettings();
    syncLanguage(initialSettings);
    _startAutoOpenTimer(initialSettings);
    wireOutlookLinks(Store);
    deliverDataChanges();
    Store.subscribe("settings", settings => {
      const previousLocale = getLocale();
      applyingSettings = true;
      try {
        syncLanguage(settings);
      } finally {
        applyingSettings = false;
      }
      const languageChanged = previousLocale !== getLocale();
      for (const view of _mountedViews.values()) view.applySettings(settings, languageChanged);
    });
    document.addEventListener('tcplus:language', () => {
      if (!applyingSettings) _mountedViews.get(_currentView)?.activate?.();
    });
    let translating = false;
    new MutationObserver(records => {
      if (translating) return;
      translating = true;
      for (const record of records) for (const node of record.addedNodes) if (node.nodeType === 1) applyTranslations(node);
      translating = false;
    }).observe(document.body, { childList: true, subtree: true });
    applyUiColor(Store.getSettings().uiAccentColor);
    Store.subscribe("settings", () => {
      if (!document.querySelector('[data-settings-dialog]')?.open) applyUiColor(Store.getSettings().uiAccentColor);
    });

    startHeaderClock({ getWorkEnd: Store.getWorkEnd });
    _renderQuickLinks();
    Store.subscribe("settings", _renderQuickLinks);
    _wireShellNav();
    await switchView("calendar");
    void initAppUpdater(Store);
  } catch (e) {
    console.error("[main] bootstrap failed:", e);
    showBootstrapError(e);
  }
  // FOUC解消: JS初期化完了後に表示
  requestAnimationFrame(() => {
    document.body.style.transition = "opacity 0.12s ease";
    document.body.style.opacity = "1";
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap);
} else {
  bootstrap();
}

// ── 自動Webオープンタイマー ──────────────────────────
// 設定された時刻に、設定されたURLを自動で開く
function _startAutoOpenTimer(initialSettings) {
  const firedMinutes = new Set();
  let firedDate, timer, url, minutes;

  function checkMinute(now) {
    const date = now.toDateString();
    if (date !== firedDate) {
      firedDate = date;
      firedMinutes.clear();
    }
    const minute = now.getHours() * 60 + now.getMinutes();
    if (minutes.has(minute) && !firedMinutes.has(minute)) {
      firedMinutes.add(minute);
      window.open(url, "_blank");
    }
  }

  function tick() {
    const now = new Date();
    timer = setTimeout(tick, (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 100);
    checkMinute(now);
  }

  function configure({ urlAutoOpenEnabled, urlAutoOpenUrl, urlAutoOpenTimes }) {
    if (!urlAutoOpenEnabled || !/^https?:\/\/\S+$/i.test(urlAutoOpenUrl) || !urlAutoOpenTimes.length) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    url = urlAutoOpenUrl;
    minutes = new Set(urlAutoOpenTimes.map(timeToMinutes));
    if (timer === undefined) tick();
    else checkMinute(new Date());
  }

  configure(initialSettings);
  Store.subscribe("settings", configure);
}
