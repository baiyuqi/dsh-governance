// 属性面板：选中节点时的字段编辑，写回 store。
import { useMemo } from 'react';
import { useEditorStore } from './store.js';
import { t } from './i18n.js';

export function PropertyPanel({ selected }) {
  const nodes = useEditorStore((s) => s.nodes);
  const updateNodeData = useEditorStore((s) => s.updateNodeData);
  const setCronAgent = useEditorStore((s) => s.setCronAgent);

  const agents = useMemo(() => nodes.filter((n) => n.type === 'agent'), [nodes]);

  if (!selected) {
    return <div className="cme-panel"><div className="cme-panel__title">{t('panel.org')}</div><div className="cme-muted cme-small">{t('panel.selectToEdit')}</div></div>;
  }

  if (selected.type === 'agent') {
    const d = selected.data ?? {};
    return (
      <div className="cme-panel">
        <div className="cme-panel__title">Agent</div>
        <div className="cme-panel__rows">
          <label className="cme-field">
            <span>{t('pd.name')}</span>
            <input value={d.name ?? ''} onChange={(e) => updateNodeData(selected.id, { name: e.target.value })} />
          </label>
          <label className="cme-field">
            <span>{t('pd.model')}</span>
            <input value={d.model ?? ''} onChange={(e) => updateNodeData(selected.id, { model: e.target.value })} />
          </label>
        </div>
      </div>
    );
  }

  if (selected.type === 'capability') {
    const d = selected.data ?? {};
    return (
      <div className="cme-panel">
        <div className="cme-panel__title">Capability</div>
        <div className="cme-panel__rows">
          <label className="cme-field">
            <span>{t('pd.name')}</span>
            <input value={d.name ?? ''} onChange={(e) => updateNodeData(selected.id, { name: e.target.value })} />
          </label>
        </div>
      </div>
    );
  }

  if (selected.type === 'skill') {
    const d = selected.data ?? {};
    return (
      <div className="cme-panel">
        <div className="cme-panel__title">Skill</div>
        <div className="cme-panel__rows">
          <label className="cme-field">
            <span>{t('pd.id')}</span>
            <input value={d.id ?? ''} readOnly />
          </label>
          <div className="cme-muted cme-small">{t('pd.editSkill')}</div>
        </div>
      </div>
    );
  }

  if (selected.type === 'cron') {
    const d = selected.data ?? {};
    return (
      <div className="cme-panel">
        <div className="cme-panel__title">Cron</div>
        <div className="cme-panel__rows">
          <label className="cme-field">
            <span>{t('pd.agent')}</span>
            <select value={selected.parentId ?? ''} onChange={(e) => setCronAgent(selected.id, e.target.value || null)}>
              <option value="">{t('pd.unspecified')}</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{(a.data ?? {}).name ?? a.id}</option>
              ))}
            </select>
          </label>
          <label className="cme-field">
            <span>{t('pd.name')}</span>
            <input value={d.name ?? ''} onChange={(e) => updateNodeData(selected.id, { name: e.target.value })} />
          </label>
          <label className="cme-field">
            <span>{t('pd.cronExpr')}</span>
            <input value={d.cronExpr ?? ''} onChange={(e) => updateNodeData(selected.id, { cronExpr: e.target.value })} />
          </label>
          <label className="cme-field">
            <span>{t('pd.note')}</span>
            <textarea value={d.message ?? ''} onChange={(e) => updateNodeData(selected.id, { message: e.target.value })} />
          </label>
          <label className="cme-check">
            <input type="checkbox" checked={d.enabled ?? true} onChange={(e) => updateNodeData(selected.id, { enabled: e.target.checked })} />
            <span>{t('pd.enabled')}</span>
          </label>
        </div>
      </div>
    );
  }

  return null;
}
