'use strict';

const { cleanName, parseQuota } = require('./profile-utils.cjs');
const ORIGIN = 'https://yun.139.com';

// Serialized into the current page. A hidden restore window still has a rendered layout.
function readAccount(origin) {
  if (location.origin !== origin || document.readyState === 'loading') return null;

  const controls = 'input, textarea, select, [contenteditable]';
  const unrelated = '.file-list, .share-list, .share-info, .member-list, .family-space, .team-space, .promotion';
  function visible(element) {
    if (element.closest(`${controls}, ${unrelated}, [hidden], [aria-hidden="true"], [inert]`)) return false;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < innerWidth && rect.top < innerHeight;
  }

  function texts(root, selector) {
    const values = [];
    for (const field of root.querySelectorAll(selector)) {
      if (!visible(field) || field.querySelector(controls)) continue;
      const text = field.innerText?.trim();
      if (text && text.length <= 128) values.push(text);
    }
    return values;
  }

  // Match the public sign-in controls, not an empty login shell or a promotional link.
  const actions = texts(document, '.login-base .default_box_login, .login-base .login-tab .tab-item, .login-box .login-btn, .login-form button');
  if (actions.some(label => /^(?:短信|手机|账号|扫码|立即|一键)?登录(?:\/注册)?$/.test(label))) {
    return { signedOut: true };
  }
  if (!/^\/w(?:\/|$)/.test(location.pathname)) return null;

  const panels = document.querySelectorAll('header, .header, .top-bar, .header-user, .user-info, .userInfo, .user-panel, .user-menu, .account-info');
  const names = new Set();
  let hasAvatar = false;
  for (const panel of panels) {
    if (panel.closest(`${unrelated}, .login-base, form`)) continue;
    const nicknames = texts(panel, '.nick-name, .nickName, .nickname, .user-nickname');
    const labels = nicknames.length ? nicknames : texts(panel, '.user-name, .userName, .user-info .name, .userInfo .name');
    if (!labels.length) continue;
    for (const label of labels) names.add(label);
    const avatars = panel.querySelectorAll('.user-avatar, .userAvatar, .user-photo, .user-head, .user-info img, .userInfo img, .avatar');
    hasAvatar ||= Array.from(avatars).some(visible);
  }
  if (names.size !== 1) return null;
  const meters = texts(document, '.user-space, .space-info, .spaceInfo, .capacity, .capacity-info, .storage-info, .space-usage');
  const [label] = names;
  const name = label.replace(/(?:\+?86[- ]?)?(1[3-9]\d)[ -]?\d{4}[ -]?(\d{4})(?!\d)/g, '$1****$2');
  return { name, hasAvatar, meters };
}

const script = `(${readAccount.toString()})(${JSON.stringify(ORIGIN)})`;

function displayName(value) {
  const name = cleanName(value);
  if (!name || /^(?:匿名(?:用户)?|访客|guest|anonymous|用户|用户名|昵称|未设置昵称|默认用户|普通用户|移动用户|中国移动(?:用户)?|移动云盘|和彩云|我的云盘|个人云盘|会员中心|(?:普通|超级|VIP)?会员|加载中[.。…]*|[-.…]+)$/i.test(name)) return '';
  if (/开通|扩容|领取|升级会员|下载客户端|免费体验|立即体验|会员权益/.test(name) || parseQuota(name)) return '';
  return name;
}

async function inspectProfile({ webContents } = {}) {
  const unknown = { connection: 'unknown' };
  try {
    const ready = () => !webContents.isDestroyed?.() && !webContents.isLoadingMainFrame?.();
    if (!ready()) return unknown;
    const url = webContents.getURL();
    if (!url.startsWith(`${ORIGIN}/`)) return unknown;
    const fields = await webContents.executeJavaScript(script, false);
    if (!ready() || webContents.getURL() !== url || !fields) return unknown;
    if (fields.signedOut) return { connection: 'login_required' };

    const name = displayName(fields.name);
    if (!name) return unknown;
    const quotas = fields.meters.filter(text => !/剩余|可用|家庭|共享|团队|赠送/.test(text)).map(parseQuota).filter(Boolean);
    const quota = quotas.every(q => q.used === quotas[0].used && q.total === quotas[0].total) ? quotas[0] : undefined;
    if (!fields.hasAvatar && !quota) return unknown;
    return { connection: 'connected', name, ...(quota ? { quota } : {}) };
  } catch {
    // Navigation or window disposal can interrupt a read.
    return unknown;
  }
}

module.exports = { inspectProfile };
