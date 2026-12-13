'use strict';

const { cleanName, parseQuota } = require('./providers/profile-utils.cjs');

// The three web drives have one persistent site profile each. They are not transfer targets.
const sites = {
  uc: { origin: 'https://drive.uc.cn',
    name: '.header-user-info .name',
    profile: '.header-user-info .avatar',
    quota: 'aside [class*="AsideFooter--wrap"], aside.ant-layout-sider',
    login: '.login-container, .login-panel, [class*="login-qrcode" i]' },
  xunlei: { origin: 'https://pan.xunlei.com',
    name: '.user-info .nickname, .user-info .name, .user-name, .user-nickname, .user__name, [class*="userInfo"] [class*="nickName" i]',
    profile: '.user-avatar, .user-info img, .user__avatar, [class*="userInfo"] [class*="avatar" i]',
    quota: '.user-space, .space-info, .capacity, [class*="storage-space"], aside',
    login: 'iframe[src^="https://i.xunlei.com/"], .login-panel' },
  mobile: { origin: 'https://yun.139.com',
    name: '.user-info .name, .user-name, .userName, .nick-name, .nickName, .userInfo .name, [class*="user-info"] [class*="nick" i]',
    profile: '.user-avatar, .user-info img, .userInfo img, .user-head, [class*="userAvatar" i], .user-photo',
    quota: '.user-space, .capacity, .space-info, [class*="space-info" i], [class*="capacity" i], aside',
    login: '.login-box, .login-form, [class*="loginPanel"], [class*="login-form"]' },
};

function readVisibleProfile(site) {
  if (location.origin !== site.origin) return null;
  const visible = selector => Array.from(document.querySelectorAll(selector)).find(element =>
    element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
  const user = visible(site.name);
  const meter = visible(site.quota);
  const quotaText = meter?.innerText?.match(/[\d.,]+\s*[KMGTPE]?(?:i?B)?\s*(?:\/|／|共|总容量[:：]?)\s*[\d.,]+\s*[KMGTPE](?:i?B)?/i)?.[0];
  const hasProfile = !!visible(site.profile);
  if (user && (hasProfile || quotaText)) return { name: user.title || user.innerText, quotaText };
  return { signedOut: !!visible(site.login) };
}

async function inspectWebProfile(provider, webContents) {
  const site = sites[provider];
  if (!site || !webContents.getURL().startsWith(site.origin + '/')) return { connection: 'unknown' };
  const profile = await webContents.executeJavaScript(`(${readVisibleProfile.toString()})(${JSON.stringify(site)})`, false);
  const name = cleanName(profile?.name);
  if (!name) return { connection: profile?.signedOut ? 'login_required' : 'unknown' };
  const quota = parseQuota(profile.quotaText);
  return { connection: 'connected', name, ...(quota ? { quota } : {}) };
}

function createWebAccounts({ store, publish }) {
  const accounts = new Map(store.getSetting('web-accounts', []).map(item => [item.provider, item]));
  function save() {
    store.setSetting('web-accounts', [...accounts.values()]);
    publish();
  }
  function update(provider, profile) {
    const previous = accounts.get(provider);
    if (profile.connection === 'unknown' || (!previous && profile.connection !== 'connected')) return;
    const name = profile.name || previous?.name;
    const quota = profile.quota || (name === previous?.name ? previous?.quota : undefined);
    if (previous?.name === name && previous?.connection === profile.connection &&
        previous?.quota?.used === quota?.used && previous?.quota?.total === quota?.total) return;
    const updatedAt = new Date().toISOString();
    accounts.set(provider, { id:`web-${provider}`, provider, name, connection:profile.connection, updatedAt,
      ...(quota ? { quota:{...quota,updatedAt:quota.updatedAt || updatedAt} } : {}) });
    save();
  }
  return {
    list: () => [...accounts.values()],
    get: provider => accounts.get(provider) || null,
    update,
    remove(provider) { if (accounts.delete(provider)) save(); },
  };
}

module.exports = { inspectWebProfile, createWebAccounts };
