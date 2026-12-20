// 属性面板：选中节点时的字段编辑，写回 store。
import { useEffect, useMemo, useState } from 'react';
import { useEditorStore } from './store.js';
import { t } from './i18n.js';

export function PropertyPanel({ selected }) {
  const nodes = useEditorStore((s) => s.nodes);
  const updateNodeData = useEditorStore((s) => s.updateNodeData);
  const setCronAgent = useEditorStore((s) => s.setCronAgent);
  const renameCapability = useEditorStore((s) => s.renameCapability);

  const [capName, setCapName] = useState(selected?.type === 'capability' ? (selected.data?.name ?? '') : '');
  useEffect(() => {
    setCapName(selected?.type === 'capability' ? (selected.data?.name ?? '') : '');
  }, [selected?.id, selected?.type, selected?.data?.name]);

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
    const commitCapName = () => {
      const nextName = capName.trim();
      if (!nextName || nextName === d.name) {
        setCapName(d.name ?? '');
        return;
      }
      renameCapability(selected.id, nextName);
      if (useEditorStore.getState().nodes.some((n) => n.id === selected.id)) {
        setCapName(d.name ?? '');
      }
    };
    return (
      <div className="cme-panel">
        <div className="cme-panel__title">Capability</div>
        <div className="cme-panel__rows">
          <label className="cme-field">
            <span>{t('pd.name')}</span>
            <input
              value={capName}
              onChange={(e) => setCapName(e.target.value)}
              onBlur={commitCapName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.target.blur();
                else if (e.key === 'Escape') setCapName(d.name ?? '');
              }}
            />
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
