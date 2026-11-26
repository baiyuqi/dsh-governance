// 双击节点弹出的属性对话框：agent / capability / skill / cron，写回 store。
import { useMemo, useState } from 'react';
import { useEditorStore } from './store.js';
import { CronScheduleEditor } from './CronScheduleEditor.jsx';

const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md', 'USER.md'];
const ICON = { agent: '🤖', capability: '🔌', skill: '🧩', cron: '⏰' };
const TITLES = { agent: 'Agent', capability: 'Capability', skill: 'Skill', cron: 'Cron' };

export function PropertyDialog({ node, onClose }) {
  const nodes = useEditorStore((s) => s.nodes);
  const updateNodeData = useEditorStore((s) => s.updateNodeData);
  const setCronAgent = useEditorStore((s) => s.setCronAgent);
  const renameSkill = useEditorStore((s) => s.renameSkill);

  const agents = useMemo(() => nodes.filter((n) => n.type === 'agent'), [nodes]);

  const d0 = node.data ?? {};
  const [name, setName] = useState(d0.name ?? '');
  const [model, setModel] = useState(d0.model ?? '');
  const [files, setFiles] = useState(() => {
    const base = PERSONA_FILES.map((fname) => ({ name: fname, content: '' }));
    for (const f of d0.files ?? []) {
      const slot = base.find((b) => b.name === f.name);
      if (slot) slot.content = f.content;
      else base.push({ name: f.name, content: f.content });
    }
    return base;
  });
  const [activeFile, setActiveFile] = useState(PERSONA_FILES[0]);
  const [skills, setSkills] = useState(() => [...(d0.skills ?? [])]);
  const [kind, setKind] = useState(d0.kind ?? 'mcp');
  const [transport, setTransport] = useState(() => {
    const t = d0.transport;
    if (t === 'stdio' || t === 'streamable-http' || t === 'sse') return t;
    return d0.command ? 'stdio' : 'streamable-http';
  });
  const [url, setUrl] = useState(d0.url ?? '');
  const [command, setCommand] = useState(d0.command ?? '');
  const [args, setArgs] = useState((d0.args ?? []).join(', '));
  const [cwd, setCwd] = useState(d0.cwd ?? '');
  const [skillId, setSkillId] = useState(d0.id ?? '');
  const [skillContent, setSkillContent] = useState(d0.content ?? '');
  const [skillDesc, setSkillDesc] = useState(d0.description ?? '');
  const [cronAgentId, setCronAgentId] = useState(node.parentId ?? '');
  const [cronName, setCronName] = useState(d0.name ?? '');
  const [cronExpr, setCronExpr] = useState(d0.cronExpr ?? '* * * * *');
  const [cronMessage, setCronMessage] = useState(d0.message ?? '');
  const [cronEnabled, setCronEnabled] = useState(d0.enabled ?? true);

  const row = (label, control) => (
    <div className="cme-property-row">
      <span className="cme-property-row__label">{label}</span>
      <div className="cme-property-row__control">{control}</div>
    </div>
  );

  return (
    <>
      <div className="cme-backdrop" onClick={onClose} />
      <div className="cme-dialog cme-property-dialog">
        <div className="cme-property-head">
          <span className={`cme-property-head__icon cme-property-head__icon--${node.type}`}>{ICON[node.type]}</span>
          <h3 className="cme-property-head__title">{TITLES[node.type]}</h3>
          <span className="cme-badge">ID: {node.id}</span>
          <button className="cme-modal-close" onClick={onClose} aria-label="关闭">✕</button>
        </div>

        <div className="cme-panel">
          <div className="cme-property-body">
            {node.type === 'agent' && (
              <>
                {row('名称', <input value={name} autoFocus onChange={(e) => { setName(e.target.value); updateNodeData(node.id, { name: e.target.value }); }} />)}
                {row('模型', <input value={model} onChange={(e) => { setModel(e.target.value); updateNodeData(node.id, { model: e.target.value }); }} />)}
                <div className="cme-section-title">persona 文件</div>
                <div className="cme-tabs">
                  {files.map((f) => (
                    <button key={f.name} type="button" className={`cme-tab${activeFile === f.name ? ' is-active' : ''}`} onClick={() => setActiveFile(f.name)}>
                      {f.name}
                    </button>
                  ))}
                </div>
                <div className="cme-tab-panel">
                  {files.map((f, i) =>
                    f.name === activeFile ? (
                      <textarea
                        key={f.name}
                        value={f.content}
                        spellCheck={false}
                        rows={10}
                        onChange={(e) => {
                          const next = files.map((x, j) => (j === i ? { ...x, content: e.target.value } : x));
                          setFiles(next);
                          updateNodeData(node.id, { files: next });
                        }}
                      />
                    ) : null,
                  )}
                </div>
                <div className="cme-section-title">私有 Skill</div>
                {skills.map((s, i) => (
                  <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <input
                      value={s.name}
                      placeholder="skill slug"
                      onChange={(e) => {
                        const next = skills.map((x, j) => (j === i ? { ...x, name: e.target.value } : x));
                        setSkills(next);
                        updateNodeData(node.id, { skills: next });
                      }}
                    />
                    <textarea
                      value={s.content}
                      spellCheck={false}
                      rows={4}
                      placeholder="SKILL.md"
                      onChange={(e) => {
                        const next = skills.map((x, j) => (j === i ? { ...x, content: e.target.value } : x));
                        setSkills(next);
                        updateNodeData(node.id, { skills: next });
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = skills.filter((_, j) => j !== i);
                        setSkills(next);
                        updateNodeData(node.id, { skills: next });
                      }}
                      style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--danger)', fontSize: 14, cursor: 'pointer', padding: 0 }}
                    >
                      删除
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const next = [...skills, { name: '', content: '' }];
                    setSkills(next);
                    updateNodeData(node.id, { skills: next });
                  }}
                  style={{ alignSelf: 'flex-start', background: 'none', border: '1px dashed var(--border-strong)', color: 'var(--muted)', padding: '4px 10px', borderRadius: 4, fontSize: 14, cursor: 'pointer' }}
                >
                  + 添加 skill
                </button>
              </>
            )}

            {node.type === 'capability' && (
              <>
                {row('名称', <input value={name} autoFocus onChange={(e) => { setName(e.target.value); updateNodeData(node.id, { name: e.target.value }); }} />)}
                {row('传输', (
                  <select value={transport} onChange={(e) => {
                    const v = e.target.value;
                    setTransport(v);
                    if (v === 'stdio') { setUrl(''); updateNodeData(node.id, { transport: v, url: null }); }
                    else { setCommand(''); setArgs(''); setCwd(''); updateNodeData(node.id, { transport: v, command: null, args: [], cwd: null }); }
                  }}>
                    <option value="stdio">stdio（本地）</option>
                    <option value="streamable-http">streamable-http（远程）</option>
                    <option value="sse">sse（远程）</option>
                  </select>
                ))}
                {transport !== 'stdio' && row('URL', <input value={url} onChange={(e) => { setUrl(e.target.value); updateNodeData(node.id, { url: e.target.value || null }); }} />)}
                {transport === 'stdio' && (
                  <>
                    {row('命令', <input value={command} onChange={(e) => { setCommand(e.target.value); updateNodeData(node.id, { command: e.target.value || null }); }} />)}
                    {row('参数', <input value={args} placeholder="逗号分隔" onChange={(e) => { setArgs(e.target.value); updateNodeData(node.id, { args: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) }); }} />)}
                    {row('工作目录', <input value={cwd} onChange={(e) => { setCwd(e.target.value); updateNodeData(node.id, { cwd: e.target.value || null }); }} />)}
                  </>
                )}
              </>
            )}

            {node.type === 'skill' && (
              <>
                {row('id', <input value={skillId} autoFocus onChange={(e) => setSkillId(e.target.value)} onBlur={() => renameSkill(node.id, skillId)} onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }} />)}
                {row('描述', <input value={skillDesc} onChange={(e) => { setSkillDesc(e.target.value); updateNodeData(node.id, { description: e.target.value }); }} />)}
                {row('SKILL.md', <textarea value={skillContent} spellCheck={false} rows={8} onChange={(e) => { setSkillContent(e.target.value); updateNodeData(node.id, { content: e.target.value }); }} />)}
              </>
            )}

            {node.type === 'cron' && (
              <>
                {row('所属 agent', (
                  <select value={cronAgentId} onChange={(e) => { const v = e.target.value; setCronAgentId(v); setCronAgent(node.id, v || null); }}>
                    <option value="">未指定</option>
                    {agents.map((a) => <option key={a.id} value={a.id}>{(a.data ?? {}).name ?? a.id}</option>)}
                  </select>
                ))}
                {row('名称', <input value={cronName} autoFocus onChange={(e) => { setCronName(e.target.value); updateNodeData(node.id, { name: e.target.value }); }} />)}
                {row('时间', <CronScheduleEditor value={cronExpr} onChange={(expr) => { setCronExpr(expr); updateNodeData(node.id, { cronExpr: expr }); }} />)}
                {row('备注', <textarea value={cronMessage} rows={3} onChange={(e) => { setCronMessage(e.target.value); updateNodeData(node.id, { message: e.target.value }); }} />)}
                {row('启用', (
                  <label className="cme-check cme-check--inline">
                    <input type="checkbox" checked={cronEnabled} onChange={(e) => { setCronEnabled(e.target.checked); updateNodeData(node.id, { enabled: e.target.checked }); }} />
                    <span>启用</span>
                  </label>
                ))}
              </>
            )}
          </div>
        </div>

        <div className="cme-modal-actions">
          <button className="cme-btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </>
  );
}
