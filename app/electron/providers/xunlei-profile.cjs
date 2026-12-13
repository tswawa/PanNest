'use strict';

const { cleanName, parseQuota } = require('./profile-utils.cjs');

const ORIGIN = 'https://pan.xunlei.com';

// Runs in the top-level page. A hidden probe still lays out the account controls.
function readAccount(origin) {
  if (location.protocol !== 'https:' || location.origin !== origin || document.readyState !== 'complete') return null;

  function visible(element) {
    if (element.closest('[hidden], [aria-hidden="true"], [aria-busy="true"], [inert], .loading, .is-loading, .skeleton')) return false;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  }

  function fieldText(element) {
    if (element.matches('input, textarea, select, [contenteditable], iframe, svg, .badge') || !visible(element)) return '';
    if (!element.childElementCount) return element.innerText || '';
    // Skip hidden fragments even when their parent field has a visible box.
    return Array.from(element.childNodes, child => {
      if (child.nodeType === Node.TEXT_NODE) return child.nodeValue;
      return child.nodeType === Node.ELEMENT_NODE ? fieldText(child) : '';
    }).join('');
  }

  function field(selector) {
    for (const node of document.querySelectorAll(selector)) {
      if (node.closest('article, [role="row"], .file-item, .file-list, .share-info, .share-header, .share-user')) continue;
      const text = fieldText(node).trim();
      if (text && text.length <= 128) return text;
    }
    return '';
  }

  // The public sign-in page embeds its login UI. Never inspect the frame itself.
  const loginFrame = '.wrapper.login-page .login-web .login-wrap iframe';
  if (Array.from(document.querySelectorAll(loginFrame)).some(visible)) return { login: true };
  const login = field('.web-header .login-btn, .web-header .btn-login, .login-web .login-title, .login-wrap button');
  if (/^(?:请先|立即|点击|扫码|账号|手机|快速)?登录(?:迅雷(?:云盘)?|\s*[/|]\s*注册)?$/.test(login)) return { login: true };
  if (Array.from(document.querySelectorAll('.wrapper.login-page')).some(visible)) return null;

  const bars = ':is(.web-header, .pan-header, header, [role="banner"], .web-aside, .web-sidebar, .sidebar, .side-bar, aside)';
  const menu = ':is(.header-user, .user-menu, .user-dropdown, .user-popover, .user-panel, .account-menu, .account-panel)';
  const surface = `:is(${bars}, ${menu})`;
  const account = `:is(${menu}, ${bars} :is(.user-info, .user-box, .user-card, .account-info, .user))`;
  const name = field(`${surface} :is(.nickname, .nick-name, .user-nickname, .user-nick, .user-info__nickname)`) ||
    field(`${surface} :is(.user-name, .username, .account-name, .user-info__name, .user__name), ${account} .name`);
  if (!name) return null;

  const quotaText = field(`${surface} :is(.quota, .quota-info, .space-info, .space-text, .user-space, .disk-space,
    .storage-space, .storage-info, .capacity, .capacity-info, .capacity-text, .space-usage, .space-size)`);
  return {
    name: name.replace(/(?:\+?86[ -]?)?(1[3-9]\d)[ -]?\d{4}[ -]?(\d{4})(?!\d)/g, '$1****$2'),
    quotaText,
  };
}

const READ_ACCOUNT = `(${readAccount.toString()})(${JSON.stringify(ORIGIN)})`;

function currentPage(webContents) {
  if (!webContents || webContents.isDestroyed?.() || webContents.isLoadingMainFrame?.()) return;
  const url = webContents.getURL();
  if (url === ORIGIN || url.startsWith(`${ORIGIN}/`)) return url;
}

async function inspectProfile({ webContents } = {}) {
  const unknown = { connection: 'unknown' };
  let timer;
  try {
    const page = currentPage(webContents);
    if (!page) return unknown;
    const result = await Promise.race([
      webContents.executeJavaScript(READ_ACCOUNT, false),
      new Promise(resolve => { timer = setTimeout(resolve, 2000, null); }),
    ]);
    if (!result || currentPage(webContents) !== page) return unknown;
    if (result.login === true) return { connection: 'login_required' };
    const name = cleanName(result.name);
    if (!name || /^(?:加载中|loading|昵称|用户名|迅雷用户|[-.·…]+)[. …]*$/i.test(name) || parseQuota(name)) return unknown;
    const quota = parseQuota(result.quotaText);
    return { connection: 'connected', name, ...(quota ? { quota } : {}) };
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { inspectProfile };
