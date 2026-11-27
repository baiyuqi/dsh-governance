// cron 时间安排的友好编辑控件：preset 预设 + 条件分段下拉 + 自然语言预览。
// 用户不接触 5 段表达式，只选频率/时间/星期/日期；表达式由 buildCron 生成。
import { useMemo } from 'react';
import { buildCron, describeCron, parseCron } from './cronSchedule.js';
import { t, weekdayLabels } from './i18n.js';

const PRESET_KEYS = {
  minute: 'cron.everyMinute',
  hour: 'cron.everyHour',
  day: 'cron.everyDay',
  weekday: 'cron.weekday',
  week: 'cron.everyWeek',
  month: 'cron.everyMonth',
  custom: 'cron.custom',
};
const PRESET_ORDER = ['minute', 'hour', 'day', 'weekday', 'week', 'month', 'custom'];

const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MONTHDAYS = Array.from({ length: 31 }, (_, i) => i + 1);
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

export function CronScheduleEditor({ value, onChange }) {
  const s = useMemo(() => parseCron(value), [value]);
  const set = (patch) => onChange(buildCron({ ...s, ...patch }));
  const needsTime = s.preset === 'day' || s.preset === 'weekday' || s.preset === 'week' || s.preset === 'month';
  const weekdays = weekdayLabels();

  return (
    <div className="cme-cron">
      <label className="cme-field">
        <span>{t('cron.frequency')}</span>
        <select value={s.preset} onChange={(e) => set({ preset: e.target.value })}>
          {PRESET_ORDER.map((p) => (
            <option key={p} value={p}>{t(PRESET_KEYS[p])}</option>
          ))}
        </select>
      </label>

      {needsTime && (
        <div className="cme-cron__row">
          {s.preset === 'week' && (
            <label className="cme-field">
              <span>{t('cron.weekdayField')}</span>
              <select value={s.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                {weekdays.map((w, i) => (
                  <option key={i} value={i}>{w}</option>
                ))}
              </select>
            </label>
          )}
          {s.preset === 'month' && (
            <label className="cme-field">
              <span>{t('cron.dateField')}</span>
              <select value={s.monthday} onChange={(e) => set({ monthday: Number(e.target.value) })}>
                {MONTHDAYS.map((d) => (
                  <option key={d} value={d}>{t('cron.dayN', { d })}</option>
                ))}
              </select>
            </label>
          )}
          <label className="cme-field">
            <span>{t('cron.timeField')}</span>
            <span className="cme-cron__time">
              <select value={s.hour} onChange={(e) => set({ hour: Number(e.target.value) })}>
                {HOURS.map((h) => (
                  <option key={h} value={h}>{h}</option>
                ))}
              </select>
              <span className="cme-cron__colon">:</span>
              <select value={s.minute} onChange={(e) => set({ minute: Number(e.target.value) })}>
                {MINUTES.map((m) => (
                  <option key={m} value={m}>{m < 10 ? `0${m}` : m}</option>
                ))}
              </select>
            </span>
          </label>
        </div>
      )}

      {s.preset === 'custom' && (
        <div className="cme-cron__grid">
          {[
            { label: t('cron.min'), idx: 0, options: MINUTES.map(String) },
            { label: t('cron.hour'), idx: 1, options: HOURS.map(String) },
            { label: t('cron.day'), idx: 2, options: MONTHDAYS.map(String) },
            { label: t('cron.month'), idx: 3, options: MONTHS.map(String) },
          ].map((f) => (
            <label className="cme-field" key={f.idx}>
              <span>{f.label}</span>
              <select
                value={s.parts[f.idx] ?? '*'}
                onChange={(e) => {
                  const parts = [...s.parts];
                  parts[f.idx] = e.target.value;
                  set({ parts });
                }}
              >
                <option value="*">*</option>
                {f.options.map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </label>
          ))}
          <label className="cme-field">
            <span>{t('cron.week')}</span>
            <select
              value={s.parts[4] ?? '*'}
              onChange={(e) => {
                const parts = [...s.parts];
                parts[4] = e.target.value;
                set({ parts });
              }}
            >
              <option value="*">*</option>
              {weekdays.map((w, i) => (
                <option key={i} value={i}>{w}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      <div className="cme-cron__desc">⏱ {describeCron(value)}</div>
    </div>
  );
}
