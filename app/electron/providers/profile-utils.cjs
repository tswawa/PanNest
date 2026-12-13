'use strict';

function cleanName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  if (!name || name.length > 60 || /[\r\n\t]|https?:\/\/|登录|注册|扫码|未登入|游客|未登錄|^(?:个人中心|用户中心|开通会员|我的网盘|全部文件|账号管理|头像|UC网盘|迅雷云盘|中国移动云盘)$/i.test(name)) return '';
  return name.replace(/(?:\+?86[- ]?)?(1[3-9]\d)\d{4}(\d{4})\b/g, '$1****$2');
}

function parseQuota(value) {
  if (typeof value !== 'string') return;
  const parts = value.replace(/[,，]/g, '').match(/(\d+(?:\.\d+)?)\s*([KMGTPE]?)(?:i?B)?\s*(?:\/|／|共|总容量[:：]?)\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?)(?:i?B)?/i);
  if (!parts || !parts[4]) return;
  const bytes = (number, unit) => Math.round(Number(number) * 1024 ** (' KMGTPE'.indexOf(unit.toUpperCase() || ' ')));
  const used = bytes(parts[1], parts[2]), total = bytes(parts[3], parts[4]);
  if (total > 0 && Number.isSafeInteger(used) && Number.isSafeInteger(total)) return { used, total };
}

module.exports = { cleanName, parseQuota };
