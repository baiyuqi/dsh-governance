// cron 5 段表达式的友好建模：preset 预设 ↔ cronExpr 互转 + 自然语言描述。
// 编辑器不暴露 5 段表达式给用户，只给 preset + 分段下拉，表达式仅在内部存储。
import { t, weekdayLabels } from './i18n.js';

export function parseCron(expr) {
  const raw = (expr || '').trim().split(/\s+/).filter(Boolean);
  const parts = [0, 1, 2, 3, 4].map((i) => raw[i] ?? '*');
  const [min, hour, day, , week] = parts;
  // list（a,b）/ step（*/n）/ range（a-b）无法用单一时间点预设表达，归 custom。
  const concrete = (s) => /^\d+$/.test(s);
  const num = (s, d) => (concrete(s) ? Number(s) : d);

  let preset;
  if (min === '*' && hour === '*') preset = 'minute';
  else if (min === '0' && hour === '*') preset = 'hour';
  else if (week === '1-5' && concrete(min) && concrete(hour)) preset = 'weekday';
  else if (/^[0-7]$/.test(week) && concrete(min) && concrete(hour)) preset = 'week';
  else if (/^[1-9][0-9]?$/.test(day) && concrete(min) && concrete(hour)) preset = 'month';
  else if (day === '*' && week === '*' && concrete(min) && concrete(hour)) preset = 'day';
  else preset = 'custom';

  let weekday = /^\d+$/.test(week) ? Number(week) : 1;
  if (weekday === 7) weekday = 0; // cron 的 7=周日，归一化到 0

  return {
    preset,
    minute: num(min, 0),
    hour: num(hour, 0),
    weekday,
    monthday: num(day, 1),
    parts,
  };
}

export function buildCron(s) {
  const mm = String(s.minute);
  const hh = String(s.hour);
  switch (s.preset) {
    case 'minute': return '* * * * *';
    case 'hour': return '0 * * * *';
    case 'day': return `${mm} ${hh} * * *`;
    case 'weekday': return `${mm} ${hh} * * 1-5`;
    case 'week': return `${mm} ${hh} * * ${s.weekday}`;
    case 'month': return `${mm} ${hh} ${s.monthday} * *`;
    case 'custom': return s.parts.join(' ');
  }
}

const pad = (n) => (n < 10 ? `0${n}` : String(n));

// custom 表达式：步进/列表/范围给专门措辞，其余逐段拼接自然语言。
function describeCustom(parts) {
  const [min, hour, day, month, week] = parts;

  // 只有分钟字段特殊、其余全 *：步进 / 列表 / 范围给专门措辞。
  if (hour === '*' && day === '*' && month === '*' && week === '*') {
    if (min.startsWith('*/')) return t('cron.desc.everyNMinutes', { n: min.slice(2) });
    if (min.includes(',')) return t('cron.desc.hourlyAt', { x: min.split(',').join('、') });
    if (min.includes('-')) return t('cron.desc.hourlyRange', { x: min });
  }

  // 其余组合：逐段拼接非 * 段，周字段翻成自然语言。
  const seg = [];
  const units = [t('cron.units.min'), t('cron.units.hour'), t('cron.units.day'), t('cron.units.month')];
  const stepUnits = [t('cron.units.minute'), t('cron.units.hourFull'), t('cron.units.day'), t('cron.units.month')];
  [min, hour, day, month].forEach((f, i) => {
    if (f === '*') return;
    if (f.startsWith('*/')) seg.push(t('cron.desc.everyN', { n: f.slice(2), unit: stepUnits[i] }));
    else seg.push(`${f.replace(/,/g, '、')} ${units[i]}`);
  });
  if (week !== '*') {
    if (week === '1-5') seg.push(t('cron.desc.workday'));
    else if (/^[0-7]$/.test(week)) seg.push(weekdayLabels()[Number(week) % 7]);
    else seg.push(t('cron.desc.weekN', { x: week.replace(/,/g, '、') }));
  }
  return seg.join(' · ') || t('cron.desc.customPlan');
}

export function describeCron(expr) {
  const s = parseCron(expr);
  if (s.preset === 'custom') return describeCustom(s.parts);
  const time = `${pad(s.hour)}:${pad(s.minute)}`;
  switch (s.preset) {
    case 'minute': return t('cron.desc.everyMinute');
    case 'hour': return t('cron.desc.everyHour');
    case 'day': return t('cron.desc.everyDay', { t: time });
    case 'weekday': return t('cron.desc.workdays', { t: time });
    case 'week': return t('cron.desc.everyWeek', { w: weekdayLabels()[s.weekday], t: time });
    case 'month': return t('cron.desc.everyMonth', { d: s.monthday, t: time });
    default: return t('cron.desc.customPlan');
  }
}
