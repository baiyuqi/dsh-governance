// cron 时间安排的友好编辑控件：preset 预设 + 条件分段下拉 + 自然语言预览。
// 用户不接触 5 段表达式，只选频率/时间/星期/日期；表达式由 buildCron 生成。
import { useMemo } from 'react';
import { buildCron, describeCron, parseCron, weekdayLabels } from './cronSchedule.js';

const PRESET_KEYS = {
  minute: '每分钟',
  hour: '每小时',
  day: '每天',
  weekday: '工作日',
  week: '每周',
  month: '每月',
  custom: '自定义',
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
        <span>频率</span>
        <select value={s.preset} onChange={(e) => set({ preset: e.target.value })}>
          {PRESET_ORDER.map((p) => (
            <option key={p} value={p}>{PRESET_KEYS[p]}</option>
          ))}
        </select>
      </label>

      {needsTime && (
        <div className="cme-cron__row">
          {s.preset === 'week' && (
            <label className="cme-field">
              <span>星期</span>
              <select value={s.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                {weekdays.map((w, i) => (
                  <option key={i} value={i}>{w}</option>
                ))}
              </select>
            </label>
          )}
          {s.preset === 'month' && (
            <label className="cme-field">
              <span>日期</span>
              <select value={s.monthday} onChange={(e) => set({ monthday: Number(e.target.value) })}>
                {MONTHDAYS.map((d) => (
                  <option key={d} value={d}>{d} 日</option>
                ))}
              </select>
            </label>
          )}
          <label className="cme-field">
            <span>时间</span>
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
            { label: '分', idx: 0, options: MINUTES.map(String) },
            { label: '时', idx: 1, options: HOURS.map(String) },
            { label: '日', idx: 2, options: MONTHDAYS.map(String) },
            { label: '月', idx: 3, options: MONTHS.map(String) },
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
            <span>周</span>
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
